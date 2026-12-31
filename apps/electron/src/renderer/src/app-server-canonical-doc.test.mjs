import assert from 'node:assert/strict'
import test from 'node:test'
import {
  JSONRPC_ERROR_CODES,
  METHOD_DOC_CLOSE,
  METHOD_DOC_EDIT,
  METHOD_DOC_OPEN,
  METHOD_DOC_READ
} from '@lody/shared/app-server-wire'
import {
  getCanonicalDocTransport,
  isCanonicalDocUnsupportedError,
  setCanonicalDocTransport
} from '../../../../../packages/components/src/providers/canonical-doc-registry.ts'
import { BridgePortClosedError, BridgeRpcClientError } from './app-server-bridge-client.ts'
import { CanonicalDocRpcError, createCanonicalDocTransport } from './app-server-canonical-doc.ts'

function createMockBridge(handler) {
  const calls = []
  return {
    calls,
    request(method, params, options) {
      calls.push({ method, params, options })
      return handler(method, params, options)
    }
  }
}

test('dispatches all 4 canonical doc/* methods with exact payloads and P0 control lane strictly on doc/close', async () => {
  const replies = {
    [METHOD_DOC_OPEN]: { handle: 'h-1' },
    [METHOD_DOC_READ]: {
      version: 'v1',
      items: [
        {
          anchor: 'a-1',
          editable: true,
          depth: 0,
          text: 'hello world',
          truncated: false,
          todo: 'todo',
          collapsed: false,
          hasChildren: false
        }
      ],
      writable: true,
      appliedOperationIds: ['op-0'],
      registered: true,
      next: null,
      operationId: 'op-1'
    },
    [METHOD_DOC_EDIT]: {
      operationId: 'op-1',
      state: 'saved',
      anchor: 'a-1'
    },
    [METHOD_DOC_CLOSE]: null
  }

  const bridge = createMockBridge(async (method) => replies[method])
  const transport = createCanonicalDocTransport({ bridge })

  const opened = await transport.open({
    workspaceId: 'lw_1',
    binding: 'dailyOutline',
    date: '2026-02-28',
    extraSecret: 'drop-me'
  })
  assert.deepEqual(opened, { handle: 'h-1' })

  const page = await transport.read({
    workspaceId: 'lw_1',
    handle: 'h-1',
    anchor: 'a-1',
    limit: 20,
    operationIds: ['op-0']
  })
  assert.deepEqual(page, replies[METHOD_DOC_READ])

  const editAppend = await transport.edit({
    workspaceId: 'lw_1',
    handle: 'h-1',
    version: 'v1',
    operationId: 'op-1',
    change: { kind: 'append', text: 'next item' }
  })
  assert.deepEqual(editAppend, { operationId: 'op-1', state: 'saved', anchor: 'a-1' })

  const editReplace = await transport.edit({
    workspaceId: 'lw_1',
    handle: 'h-1',
    version: 'v1',
    operationId: 'op-2',
    change: { kind: 'replace', anchor: 'a-1', start: 0, end: 5, text: 'hi' }
  })
  assert.deepEqual(editReplace, { operationId: 'op-1', state: 'saved', anchor: 'a-1' })

  const editTodo = await transport.edit({
    workspaceId: 'lw_1',
    handle: 'h-1',
    version: 'v1',
    operationId: 'op-3',
    change: { kind: 'setTodo', anchor: 'a-1', state: 'done' }
  })
  assert.deepEqual(editTodo, { operationId: 'op-1', state: 'saved', anchor: 'a-1' })

  await transport.close({ workspaceId: 'lw_1', handle: 'h-1' })

  assert.deepEqual(
    bridge.calls.map((c) => c.method),
    [
      METHOD_DOC_OPEN,
      METHOD_DOC_READ,
      METHOD_DOC_EDIT,
      METHOD_DOC_EDIT,
      METHOD_DOC_EDIT,
      METHOD_DOC_CLOSE
    ]
  )
  assert.deepEqual(
    bridge.calls.filter((c) => c.options?.control === true).map((c) => c.method),
    [METHOD_DOC_CLOSE]
  )
  assert.equal(bridge.calls.filter((c) => c.options?.control === false).length, 5)
  assert.equal('extraSecret' in bridge.calls[0].params, false)
  assert.deepEqual(bridge.calls[0].params, {
    workspaceId: 'lw_1',
    binding: 'dailyOutline',
    date: '2026-02-28'
  })
  assert.deepEqual(bridge.calls[5].params, {
    workspaceId: 'lw_1',
    handle: 'h-1'
  })
})

test('rejects invalid client inputs without dispatching over the bridge', async () => {
  const bridge = createMockBridge(async () => ({}))
  const transport = createCanonicalDocTransport({ bridge })

  const invalidCalls = [
    () => transport.open({ workspaceId: ' lw_1 ', binding: 'dailyOutline', date: '2026-02-28' }),
    () => transport.open({ workspaceId: 'lw_1\n', binding: 'dailyOutline', date: '2026-02-28' }),
    () => transport.open({ workspaceId: 'lw_1', binding: 'unknown', date: '2026-02-28' }),
    () => transport.open({ workspaceId: 'lw_1', binding: 'dailyOutline', date: '2026/02/28' }),
    () => transport.read({ workspaceId: 'lw_1', handle: '' }),
    () => transport.read({ workspaceId: 'lw_1', handle: 'h-1', limit: 0 }),
    () => transport.read({ workspaceId: 'lw_1', handle: 'h-1', limit: 41 }),
    () => transport.read({ workspaceId: 'lw_1', handle: 'h-1', after: 'a-1' }),
    () =>
      transport.read({
        workspaceId: 'lw_1',
        handle: 'h-1',
        version: 'v1',
        after: 'a-1',
        anchor: 'a-2'
      }),
    () =>
      transport.read({
        workspaceId: 'lw_1',
        handle: 'h-1',
        operationIds: Array.from({ length: 17 }, (_, i) => `op-${i}`)
      }),
    () =>
      transport.edit({
        workspaceId: 'lw_1',
        handle: 'h-1',
        version: 'v1',
        operationId: 'op-1',
        change: { kind: 'append', text: 'bad\0text' }
      }),
    () =>
      transport.edit({
        workspaceId: 'lw_1',
        handle: 'h-1',
        version: 'v1',
        operationId: 'op-1',
        change: { kind: 'replace', anchor: 'a-1', start: 5, end: 2, text: 'x' }
      }),
    () =>
      transport.edit({
        workspaceId: 'lw_1',
        handle: 'h-1',
        version: 'v1',
        operationId: 'op-1',
        change: { kind: 'setTodo', anchor: 'a-1', state: 'invalid' }
      }),
    () => transport.close({ workspaceId: 'lw_1', handle: 'h-1\t' })
  ]

  for (const run of invalidCalls) {
    await assert.rejects(run, (err) => {
      assert.ok(err instanceof CanonicalDocRpcError)
      assert.equal(err.code, 'invalidRequest')
      assert.equal(err.rpcCode, JSONRPC_ERROR_CODES.INVALID_PARAMS)
      return true
    })
  }
  assert.equal(bridge.calls.length, 0)
})

test('maps JSON-RPC errors honestly and exposes registry/unsupported helpers', async () => {
  const cases = [
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.CONFLICT,
        message: 'changed',
        data: { code: 'stale' }
      }),
      'stale',
      JSONRPC_ERROR_CODES.CONFLICT
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.CONFLICT,
        message: 'bare conflict'
      }),
      'stale',
      JSONRPC_ERROR_CODES.CONFLICT
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.CONFLICT,
        message: 'closed handle',
        data: { code: 'closed' }
      }),
      'closed',
      JSONRPC_ERROR_CODES.CONFLICT
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.UNAVAILABLE,
        message: 'unsupported',
        data: { code: 'unsupported' }
      }),
      'unsupported',
      JSONRPC_ERROR_CODES.UNAVAILABLE
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.UNAVAILABLE,
        message: 'bare unavailable'
      }),
      'unsupported',
      JSONRPC_ERROR_CODES.UNAVAILABLE
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.UNAVAILABLE,
        message: 'uncertain write',
        data: { code: 'unconfirmed' }
      }),
      'unconfirmed',
      JSONRPC_ERROR_CODES.UNAVAILABLE
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
        message: 'missing'
      }),
      'unsupported',
      JSONRPC_ERROR_CODES.METHOD_NOT_FOUND
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.UNAUTHORIZED,
        message: 'denied'
      }),
      'unauthorized',
      JSONRPC_ERROR_CODES.UNAUTHORIZED
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.INVALID_PARAMS,
        message: 'bad params'
      }),
      'invalidRequest',
      JSONRPC_ERROR_CODES.INVALID_PARAMS
    ],
    [
      new BridgeRpcClientError({
        code: JSONRPC_ERROR_CODES.BUSY,
        message: 'busy'
      }),
      'busy',
      JSONRPC_ERROR_CODES.BUSY
    ],
    [new BridgePortClosedError('port closed'), 'closed', undefined],
    [new Error('network drop'), 'unconfirmed', undefined]
  ]

  for (const [thrown, expectedCode, expectedRpcCode] of cases) {
    const transport = createCanonicalDocTransport({
      bridge: createMockBridge(async () => {
        throw thrown
      })
    })
    await assert.rejects(
      () => transport.open({ workspaceId: 'lw_1', binding: 'dailyOutline', date: '2026-02-28' }),
      (err) => {
        assert.ok(err instanceof CanonicalDocRpcError)
        assert.equal(err.code, expectedCode)
        assert.equal(err.rpcCode, expectedRpcCode)
        return true
      }
    )
  }

  assert.equal(isCanonicalDocUnsupportedError({ code: 'unsupported' }), true)
  assert.equal(isCanonicalDocUnsupportedError({ rpcCode: -32601 }), true)
  assert.equal(isCanonicalDocUnsupportedError({ rpcCode: -32005 }), true)
  assert.equal(isCanonicalDocUnsupportedError({ rpcCode: -32005, code: 'unconfirmed' }), false)
  assert.equal(isCanonicalDocUnsupportedError({ code: 'stale' }), false)

  const dummy = createCanonicalDocTransport({
    bridge: createMockBridge(async () => ({ handle: 'h-1' }))
  })
  setCanonicalDocTransport(dummy)
  assert.equal(getCanonicalDocTransport(), dummy)
  setCanonicalDocTransport(null)
  assert.equal(getCanonicalDocTransport(), null)
})

test('fails closed when disposed before or during an in-flight RPC', async () => {
  let disposed = true
  const bridgeBefore = createMockBridge(async () => ({ handle: 'h-1' }))
  const tBefore = createCanonicalDocTransport({
    bridge: bridgeBefore,
    isDisposed: () => disposed
  })
  await assert.rejects(
    () => tBefore.open({ workspaceId: 'lw_1', binding: 'dailyOutline', date: '2026-02-28' }),
    (err) => err instanceof CanonicalDocRpcError && err.code === 'closed'
  )
  assert.equal(bridgeBefore.calls.length, 0)

  disposed = false
  let resolveRpc
  const tDuring = createCanonicalDocTransport({
    bridge: createMockBridge(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve
        })
    ),
    isDisposed: () => disposed
  })
  const pending = tDuring.open({
    workspaceId: 'lw_1',
    binding: 'dailyOutline',
    date: '2026-02-28'
  })
  disposed = true
  resolveRpc({ handle: 'late-handle' })
  await assert.rejects(
    () => pending,
    (err) => err instanceof CanonicalDocRpcError && err.code === 'closed'
  )
})

test('rejects malformed doc/read, doc/edit, and doc/close responses as unconfirmed', async () => {
  const badRead = createCanonicalDocTransport({
    bridge: createMockBridge(async () => ({
      version: 'v1',
      items: 'not-an-array',
      writable: true,
      registered: true
    }))
  })
  await assert.rejects(
    () => badRead.read({ workspaceId: 'lw_1', handle: 'h-1' }),
    (err) => err instanceof CanonicalDocRpcError && err.code === 'unconfirmed'
  )

  const badEdit = createCanonicalDocTransport({
    bridge: createMockBridge(async () => ({
      operationId: 'op-1',
      state: 'bogus',
      anchor: null
    }))
  })
  await assert.rejects(
    () =>
      badEdit.edit({
        workspaceId: 'lw_1',
        handle: 'h-1',
        version: 'v1',
        operationId: 'op-1',
        change: { kind: 'append', text: 'hi' }
      }),
    (err) => err instanceof CanonicalDocRpcError && err.code === 'unconfirmed'
  )

  const badClose = createCanonicalDocTransport({
    bridge: createMockBridge(async () => ({ unexpected: true }))
  })
  await assert.rejects(
    () => badClose.close({ workspaceId: 'lw_1', handle: 'h-1' }),
    (err) => err instanceof CanonicalDocRpcError && err.code === 'unconfirmed'
  )
})

import { describe, expect, it } from 'vitest';
import {
  JSONRPC_ERROR_CODES,
  METHOD_CALL_CANCEL,
  METHOD_CLIENT_EXECUTE,
  METHOD_INPUT_SUBMIT,
  METHOD_SCOPE_INVALIDATED,
  METHOD_TURN_STOP,
  METHOD_VIEW_ACK,
  METHOD_VIEW_CHANGED,
  METHOD_VIEW_READ,
  METHOD_VIEW_WATCH,
  METHOD_WATCH_CLOSE,
  METHOD_WORKSPACE_ATTACH,
  METHOD_WORKSPACE_DETACH,
} from '../src/app-server-wire';
import {
  CanonicalDisplayError,
  createCanonicalDisplayClient,
  type CanonicalDisplayCapabilities,
  type CanonicalDisplayPage,
  type CanonicalDisplayPageInfo,
  type CanonicalDisplayRpcNotifyOptions,
  type CanonicalDisplayRpcRequestOptions,
  type CanonicalDisplayRpcTransport,
  type CanonicalDisplayWasmModule,
  type CanonicalDisplayWasmWindowClient,
  type CanonicalDisplayWatchEvent,
} from '../src/canonical-display-client';

interface RecordedRequest {
  method: string;
  params: unknown;
  options?: CanonicalDisplayRpcRequestOptions;
}

interface RecordedNotification {
  method: string;
  params: unknown;
  options?: CanonicalDisplayRpcNotifyOptions;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function assertNoForbiddenMethods(
  requests: readonly RecordedRequest[],
  notifications: readonly RecordedNotification[]
): void {
  const allMethods = [...requests.map((r) => r.method), ...notifications.map((n) => n.method)];
  for (const method of allMethods) {
    expect(method).not.toBe(METHOD_CLIENT_EXECUTE);
    expect(method.startsWith('next')).toBe(false);
    expect(method.startsWith('e2ee/')).toBe(false);
    expect(method.startsWith('host/')).toBe(false);
    expect(method.startsWith('roost')).toBe(false);
  }
}

function makePageInfo(overrides?: Partial<CanonicalDisplayPageInfo>): CanonicalDisplayPageInfo {
  return {
    before: null,
    after: null,
    consistency: 'live',
    coverage: 'complete',
    sync: 'local',
    ...overrides,
  };
}

function makePage(
  revision: number,
  body: string,
  rowId = 'row-1',
  version = revision
): CanonicalDisplayPage {
  return {
    revision,
    items: [{ id: rowId, version, body }],
    ...makePageInfo(),
  };
}

interface FakeTransportHandle {
  transport: CanonicalDisplayRpcTransport;
  requests: RecordedRequest[];
  notifications: RecordedNotification[];
  emit(method: string, params: unknown): void;
  setClosed(closed: boolean): void;
  getListenerCount(): number;
  getPendingRequest(predicate: (req: RecordedRequest) => boolean): {
    req: RecordedRequest;
    deferred: Deferred<unknown>;
  };
}

function createFakeTransport(
  handler?: (
    method: string,
    params: unknown,
    options: CanonicalDisplayRpcRequestOptions | undefined,
    deferred: Deferred<unknown>
  ) => boolean | void
): FakeTransportHandle {
  const requests: RecordedRequest[] = [];
  const notifications: RecordedNotification[] = [];
  const handlers = new Set<(method: string, params: unknown) => void>();
  const pending: Array<{ req: RecordedRequest; deferred: Deferred<unknown> }> = [];
  let closed = false;

  const transport: CanonicalDisplayRpcTransport = {
    request(method, params, options) {
      const req: RecordedRequest = { method, params, options };
      requests.push(req);
      const deferred = createDeferred<unknown>();
      pending.push({ req, deferred });
      handler?.(method, params, options, deferred);
      return deferred.promise;
    },
    notify(method, params, options) {
      notifications.push({ method, params, options });
    },
    onNotification(listener) {
      handlers.add(listener);
      return () => {
        handlers.delete(listener);
      };
    },
    isClosed: () => closed,
  };

  return {
    transport,
    requests,
    notifications,
    emit(method, params) {
      for (const listener of [...handlers]) {
        listener(method, params);
      }
    },
    setClosed(next) {
      closed = next;
    },
    getListenerCount: () => handlers.size,
    getPendingRequest(predicate) {
      const found = pending.find((entry) => predicate(entry.req));
      if (!found) {
        throw new Error('Expected pending request was not recorded');
      }
      return found;
    },
  };
}

interface FakeWasmState {
  created: Array<{ scopeId: number; capabilities: CanonicalDisplayCapabilities }>;
  freedCount: number;
  closedWatches: number[];
  failedCalls: number[];
  submitCalls: string[];
  stopCalls: string[];
  lookupCalls: string[];
  noticeInputs: string[];
  receiveRefreshInputs: string[];
}

function createFakeWasmModule(options?: {
  noticeHandler?: (
    scopeId: number,
    parsed: { method: string; params: Record<string, unknown> }
  ) => string;
  watchMethodOverride?: string;
  receiveRefreshResult?: (reply: { id: number; result: unknown }) => string;
}): { wasm: CanonicalDisplayWasmModule; state: FakeWasmState } {
  let nextId = 1;
  const state: FakeWasmState = {
    created: [],
    freedCount: 0,
    closedWatches: [],
    failedCalls: [],
    submitCalls: [],
    stopCalls: [],
    lookupCalls: [],
    noticeInputs: [],
    receiveRefreshInputs: [],
  };

  const allocId = (): number => {
    const id = nextId;
    nextId += 1;
    return id;
  };

  const wasm: CanonicalDisplayWasmModule = {
    createClient(scopeId, capabilities) {
      state.created.push({ scopeId, capabilities });

      const client: CanonicalDisplayWasmWindowClient = {
        watch(json) {
          const id = allocId();
          const params = JSON.parse(json) as Record<string, unknown>;
          return JSON.stringify({
            id,
            method: options?.watchMethodOverride ?? METHOD_VIEW_WATCH,
            params,
          });
        },
        read(json) {
          const id = allocId();
          const params = JSON.parse(json) as Record<string, unknown>;
          return JSON.stringify({ id, method: METHOD_VIEW_READ, params });
        },
        receive(json) {
          const parsed = JSON.parse(json) as { id: number; result: unknown };
          return JSON.stringify(parsed.result);
        },
        receive_refresh(json) {
          state.receiveRefreshInputs.push(json);
          const parsed = JSON.parse(json) as { id: number; result: unknown };
          if (options?.receiveRefreshResult) {
            return options.receiveRefreshResult(parsed);
          }
          return JSON.stringify(parsed.result);
        },
        notice(json) {
          state.noticeInputs.push(json);
          const parsed = JSON.parse(json) as {
            method: string;
            params: Record<string, unknown>;
          };
          if (options?.noticeHandler) {
            return options.noticeHandler(scopeId, parsed);
          }
          if (parsed.method === METHOD_SCOPE_INVALIDATED) {
            return JSON.stringify({ invalidated: parsed.params.scopeId === scopeId });
          }
          if (parsed.method === METHOD_VIEW_CHANGED) {
            const watchId = parsed.params.watchId as number;
            const seq = (parsed.params.seq as number) ?? 1;
            const outcome: Record<string, unknown> = {
              watchId,
              ack: { method: METHOD_VIEW_ACK, params: { watchId, seq } },
            };
            if (parsed.params.append !== undefined) outcome.append = parsed.params.append;
            if (parsed.params.page !== undefined) outcome.page = parsed.params.page;
            if (parsed.params.closed !== undefined) outcome.closed = parsed.params.closed;
            if (parsed.params.refresh === true) {
              const refreshId = allocId();
              outcome.refresh = {
                id: refreshId,
                method: METHOD_VIEW_READ,
                params: { query: { kind: 'refresh', watchId } },
              };
            }
            return JSON.stringify(outcome);
          }
          return JSON.stringify({});
        },
        submit(json) {
          if (!capabilities.inputSubmit || !capabilities.inputReceipt) {
            throw 'unsupported';
          }
          state.submitCalls.push(json);
          const id = allocId();
          return JSON.stringify({
            id,
            method: METHOD_INPUT_SUBMIT,
            params: JSON.parse(json),
          });
        },
        lookup(json) {
          state.lookupCalls.push(json);
          const id = allocId();
          return JSON.stringify({
            id,
            method: METHOD_VIEW_READ,
            params: { query: { kind: 'receipt', key: JSON.parse(json) } },
          });
        },
        stop(json) {
          if (!capabilities.turnStop) {
            throw 'unsupported';
          }
          state.stopCalls.push(json);
          const id = allocId();
          return JSON.stringify({
            id,
            method: METHOD_TURN_STOP,
            params: JSON.parse(json),
          });
        },
        finish(_id, json) {
          const parsed = JSON.parse(json) as { id: number; result: unknown };
          return JSON.stringify(parsed.result);
        },
        watch_close(watchId) {
          const id = allocId();
          return JSON.stringify({
            id,
            method: METHOD_WATCH_CLOSE,
            params: { watchId },
          });
        },
        call_cancel(targetId) {
          const id = allocId();
          return JSON.stringify({
            id,
            method: METHOD_CALL_CANCEL,
            params: { id: targetId },
          });
        },
        close(watchId) {
          state.closedWatches.push(watchId);
        },
        fail(id) {
          state.failedCalls.push(id);
        },
        free() {
          state.freedCount += 1;
        },
      };

      return client;
    },
  };

  return { wasm, state };
}

describe('canonical-display-client', () => {
  it('attaches strictly and detaches idempotently on the P0 control lane', async () => {
    const fake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 7,
          workspaceId: 'ws-1',
          machineId: 'm-1',
          userId: 'u-1',
          capabilities: {
            history: true,
            inputSubmit: false,
            inputReceipt: false,
            turnStop: false,
            pageReplace: true,
            viewDelta: 1,
          },
        });
      }
      if (method === METHOD_WORKSPACE_DETACH) {
        deferred.resolve({ detached: true });
      }
    });
    const { wasm, state } = createFakeWasmModule();
    const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });

    const info = await client.attach('ws-1');
    expect(info.scopeId).toBe(7);
    expect(info.capabilities.inputSubmit).toBe(false);
    expect(info.capabilities.turnStop).toBe(false);
    expect(client.isAttached()).toBe(true);
    expect(fake.getListenerCount()).toBe(1);
    expect(state.created).toEqual([
      {
        scopeId: 7,
        capabilities: {
          history: true,
          inputSubmit: false,
          inputReceipt: false,
          turnStop: false,
          pageReplace: true,
          viewDelta: 1,
        },
      },
    ]);

    await Promise.all([client.detach(), client.detach()]);
    await client.detach();

    expect(client.isAttached()).toBe(false);
    expect(client.isClosed()).toBe(true);
    expect(fake.getListenerCount()).toBe(0);
    expect(state.freedCount).toBe(1);

    const detachRequests = fake.requests.filter((r) => r.method === METHOD_WORKSPACE_DETACH);
    expect(detachRequests).toHaveLength(1);
    expect(detachRequests[0]?.params).toEqual({ scopeId: 7 });
    expect(detachRequests[0]?.options?.control).toBe(true);

    await expect(
      client.read({ kind: 'history' }, { at: 'tail', rows: 10, bytes: 4096 })
    ).rejects.toMatchObject({
      name: 'CanonicalDisplayError',
      code: 'closed',
    });
    assertNoForbiddenMethods(fake.requests, fake.notifications);
  });

  it('rejects malformed or mismatched workspace/attach responses without creating Wasm state', async () => {
    const cases: Array<{ name: string; payload: unknown; expectedCode: string }> = [
      {
        name: 'invalid scopeId 0',
        payload: { scopeId: 0, capabilities: { history: true } },
        expectedCode: 'invalidRequest',
      },
      {
        name: 'mismatched workspaceId',
        payload: { scopeId: 3, workspaceId: 'ws-other', capabilities: { history: true } },
        expectedCode: 'unauthorized',
      },
      {
        name: 'missing capabilities',
        payload: { scopeId: 3, workspaceId: 'ws-1' },
        expectedCode: 'invalidRequest',
      },
      {
        name: 'non-boolean capability flag',
        payload: { scopeId: 3, capabilities: { inputSubmit: 'yes' } },
        expectedCode: 'invalidRequest',
      },
    ];

    for (const tc of cases) {
      const fake = createFakeTransport((method, _params, _opts, deferred) => {
        if (method === METHOD_WORKSPACE_ATTACH) deferred.resolve(tc.payload);
      });
      const { wasm, state } = createFakeWasmModule();
      const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });

      await expect(client.attach('ws-1')).rejects.toMatchObject({
        code: tc.expectedCode,
      });
      expect(state.created).toHaveLength(0);
      expect(fake.getListenerCount()).toBe(0);
      assertNoForbiddenMethods(fake.requests, fake.notifications);
    }
  });

  it('buffers early view/changed notices, sends control view/ack, handles UTF-8 Append, Replace, Refresh, and control watch/close', async () => {
    const fake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 11,
          workspaceId: 'ws-1',
          capabilities: {
            history: true,
            inputSubmit: false,
            inputReceipt: false,
            turnStop: false,
            pageReplace: true,
          },
        });
      }
      if (method === METHOD_WATCH_CLOSE) {
        deferred.resolve({ closed: true });
      }
    });
    const { wasm, state } = createFakeWasmModule({
      receiveRefreshResult: (reply) => {
        const val = reply.result as { unchanged?: boolean };
        if (val.unchanged) return 'null';
        return JSON.stringify(reply.result);
      },
    });
    const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });
    await client.attach('ws-1');

    const events: CanonicalDisplayWatchEvent[] = [];
    const watchPromise = client.watch(
      { kind: 'history', sessionId: 's-1' },
      { at: 'tail', rows: 20, bytes: 8192 },
      (ev) => {
        events.push(ev);
      }
    );

    const watchReq = fake.getPendingRequest((r) => r.method === METHOD_VIEW_WATCH);
    const watchId = watchReq.req.options?.requestId as number;

    // Emit early Append and Replace notices BEFORE view/watch resolves.
    // "你好" is 6 UTF-8 bytes, so offset must be 6.
    fake.emit(METHOD_VIEW_CHANGED, {
      watchId,
      seq: 1,
      append: {
        base: 1,
        revision: 2,
        info: makePageInfo(),
        rows: [{ id: 'row-1', version: 2, offset: 6, text: '世界' }],
      },
    });
    fake.emit(METHOD_VIEW_CHANGED, {
      watchId,
      seq: 2,
      page: makePage(3, 'replaced'),
    });

    // Neither notice should have fired before the initial snapshot.
    expect(events).toHaveLength(0);
    expect(fake.notifications).toHaveLength(0);

    // Resolve view/watch with initial snapshot.
    watchReq.deferred.resolve(makePage(1, '你好', 'row-1', 1));
    const handle = await watchPromise;

    expect(events.map((e) => e.kind)).toEqual(['snapshot', 'append', 'replacePage']);
    expect(events[0]?.kind === 'snapshot' && events[0].page.items[0]?.body).toBe('你好');
    expect(events[1]?.kind === 'append' && events[1].page?.items[0]?.body).toBe('你好世界');
    expect(events[2]?.kind === 'replacePage' && events[2].page.items[0]?.body).toBe('replaced');

    // Both acknowledgements must use P0 control lane.
    expect(fake.notifications).toHaveLength(2);
    for (const notice of fake.notifications) {
      expect(notice.method).toBe(METHOD_VIEW_ACK);
      expect(notice.options?.control).toBe(true);
    }

    // Trigger Refresh effect returning a changed page.
    fake.emit(METHOD_VIEW_CHANGED, { watchId, seq: 3, refresh: true });
    const firstRefresh = fake.getPendingRequest((r) => r.method === METHOD_VIEW_READ);
    firstRefresh.deferred.resolve(makePage(4, 'refreshed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toHaveLength(4);
    expect(events[3]?.kind === 'replacePage' && events[3].page.items[0]?.body).toBe('refreshed');
    expect(state.receiveRefreshInputs).toHaveLength(1);

    // Trigger Refresh effect returning unchanged ('null') -> no extra event.
    fake.emit(METHOD_VIEW_CHANGED, { watchId, seq: 4, refresh: true });
    const refreshReads = fake.requests.filter((r) => r.method === METHOD_VIEW_READ);
    expect(refreshReads).toHaveLength(2);
    const secondRefresh = fake.getPendingRequest(
      (r) =>
        r.method === METHOD_VIEW_READ &&
        r.options?.requestId === refreshReads[1]?.options?.requestId
    );
    secondRefresh.deferred.resolve({ unchanged: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toHaveLength(4);

    // Close watch idempotently over P0 control lane.
    await Promise.all([handle.close(), handle.close()]);
    const closeReqs = fake.requests.filter((r) => r.method === METHOD_WATCH_CLOSE);
    expect(closeReqs).toHaveLength(1);
    expect(closeReqs[0]?.params).toEqual({ watchId });
    expect(closeReqs[0]?.options?.control).toBe(true);
    assertNoForbiddenMethods(fake.requests, fake.notifications);
  });

  it('closes watch when an Append violates UTF-8 byte offset', async () => {
    const fake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 12,
          workspaceId: 'ws-1',
          capabilities: { history: true },
        });
      }
      if (method === METHOD_VIEW_WATCH) {
        deferred.resolve(makePage(1, '你好', 'row-1', 1));
      }
    });
    const { wasm, state } = createFakeWasmModule();
    const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });
    await client.attach('ws-1');

    const events: CanonicalDisplayWatchEvent[] = [];
    const handle = await client.watch(
      { kind: 'history' },
      { at: 'tail', rows: 10, bytes: 4096 },
      (ev) => events.push(ev)
    );

    // String length of "你好" is 2, but UTF-8 byte length is 6 -> offset 2 must fail closed.
    fake.emit(METHOD_VIEW_CHANGED, {
      watchId: handle.watchId,
      seq: 1,
      append: {
        base: 1,
        revision: 2,
        info: makePageInfo(),
        rows: [{ id: 'row-1', version: 2, offset: 2, text: '!' }],
      },
    });

    expect(events.map((e) => e.kind)).toEqual(['snapshot', 'closed']);
    expect(state.closedWatches).toContain(handle.watchId);
    assertNoForbiddenMethods(fake.requests, fake.notifications);
  });

  it('sends control call/cancel when AbortSignal fires during view/read', async () => {
    const fake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 15,
          workspaceId: 'ws-1',
          capabilities: { history: true },
        });
      }
      if (method === METHOD_CALL_CANCEL) {
        deferred.resolve({ accepted: true });
      }
    });
    const { wasm, state } = createFakeWasmModule();
    const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });
    await client.attach('ws-1');

    // Already aborted signal rejects without issuing any RPC.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      client.read({ kind: 'history' }, { at: 'tail', rows: 5, bytes: 2048 }, preAborted.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.requests.filter((r) => r.method === METHOD_VIEW_READ)).toHaveLength(0);

    // In-flight read abort triggers call/cancel on P0 control lane.
    const controller = new AbortController();
    const readPromise = client.read(
      { kind: 'history' },
      { at: 'tail', rows: 5, bytes: 2048 },
      controller.signal
    );
    const readReq = fake.getPendingRequest((r) => r.method === METHOD_VIEW_READ);
    const readId = readReq.req.options?.requestId as number;

    controller.abort();

    const cancelReqs = fake.requests.filter((r) => r.method === METHOD_CALL_CANCEL);
    expect(cancelReqs).toHaveLength(1);
    expect(cancelReqs[0]?.params).toEqual({ id: readId });
    expect(cancelReqs[0]?.options?.control).toBe(true);

    readReq.deferred.reject({ code: JSONRPC_ERROR_CODES.CANCELLED, message: 'cancelled' });
    await expect(readPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(state.failedCalls).toContain(readId);
    assertNoForbiddenMethods(fake.requests, fake.notifications);
  });

  it('enforces capability gating locally for submit and stopTurn', async () => {
    // 1. Read-only session (including inputSubmit=true without inputReceipt=true).
    const roFake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 21,
          workspaceId: 'ws-ro',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: false,
            turnStop: false,
          },
        });
      }
    });
    const roWasm = createFakeWasmModule();
    const roClient = createCanonicalDisplayClient({
      transport: roFake.transport,
      wasm: roWasm.wasm,
    });
    await roClient.attach('ws-ro');

    await expect(
      roClient.submit({ sessionId: 's-1', inputId: 'i-1', text: 'hi' })
    ).rejects.toMatchObject({
      name: 'CanonicalDisplayError',
      code: 'unsupported',
    });
    await expect(
      roClient.stopTurn({ sessionId: 's-1', expectedTurnId: 't-1' })
    ).rejects.toMatchObject({
      name: 'CanonicalDisplayError',
      code: 'unsupported',
    });

    expect(roWasm.state.submitCalls).toHaveLength(0);
    expect(roWasm.state.stopCalls).toHaveLength(0);
    expect(roFake.requests.map((r) => r.method)).toEqual([METHOD_WORKSPACE_ATTACH]);

    // 2. Writable session emits canonical input/submit, view/read (lookup), and control turn/stop.
    const rwFake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 22,
          workspaceId: 'ws-rw',
          capabilities: {
            history: true,
            inputSubmit: true,
            inputReceipt: true,
            turnStop: true,
          },
        });
      }
      if (method === METHOD_INPUT_SUBMIT) deferred.resolve('accepted');
      if (method === METHOD_VIEW_READ) deferred.resolve('savedInOrder');
      if (method === METHOD_TURN_STOP) deferred.resolve('applied');
    });
    const rwWasm = createFakeWasmModule();
    const rwClient = createCanonicalDisplayClient({
      transport: rwFake.transport,
      wasm: rwWasm.wasm,
    });
    await rwClient.attach('ws-rw');

    expect(await rwClient.submit({ sessionId: 's-1', inputId: 'i-1', text: 'hello' })).toBe(
      'accepted'
    );
    expect(
      await rwClient.lookupReceipt({
        target: { workspaceId: 'ws-rw', sessionId: 's-1', machineId: 'm-1' },
        inputId: 'i-1',
      })
    ).toBe('savedInOrder');
    expect(await rwClient.stopTurn({ sessionId: 's-1', expectedTurnId: 't-1' })).toBe('applied');

    const stopReq = rwFake.requests.find((r) => r.method === METHOD_TURN_STOP);
    expect(stopReq?.options?.control).toBe(true);
    assertNoForbiddenMethods(roFake.requests, roFake.notifications);
    assertNoForbiddenMethods(rwFake.requests, rwFake.notifications);
  });

  it('ignores unrelated scope/invalidated and immediately poisons on matching scopeId', async () => {
    const fake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 42,
          workspaceId: 'ws-1',
          capabilities: { history: true },
        });
      }
      if (method === METHOD_VIEW_WATCH) {
        deferred.resolve(makePage(1, 'secret-visible-text'));
      }
    });
    const { wasm, state } = createFakeWasmModule();
    const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });
    await client.attach('ws-1');

    const events: CanonicalDisplayWatchEvent[] = [];
    await client.watch({ kind: 'history' }, { at: 'tail', rows: 10, bytes: 4096 }, (ev) =>
      events.push(ev)
    );

    const pendingRead = client.read({ kind: 'history' }, { at: 'tail', rows: 5, bytes: 1024 });

    // Unrelated scopeId must be ignored.
    fake.emit(METHOD_SCOPE_INVALIDATED, { scopeId: 999 });
    expect(client.isInvalidated()).toBe(false);
    expect(state.freedCount).toBe(0);
    expect(events.map((e) => e.kind)).toEqual(['snapshot']);

    // Matching scopeId immediately poisons, frees Wasm, notifies watches, and rejects calls with 'closed'.
    fake.emit(METHOD_SCOPE_INVALIDATED, { scopeId: 42 });
    expect(client.isInvalidated()).toBe(true);
    expect(client.isClosed()).toBe(true);
    expect(state.freedCount).toBe(1);
    expect(fake.getListenerCount()).toBe(0);
    expect(events).toEqual([
      { kind: 'snapshot', page: makePage(1, 'secret-visible-text') },
      { kind: 'invalidated', scopeId: 42 },
    ]);

    await expect(pendingRead).rejects.toMatchObject({
      name: 'CanonicalDisplayError',
      code: 'closed',
    });
    await expect(
      client.read({ kind: 'history' }, { at: 'tail', rows: 5, bytes: 1024 })
    ).rejects.toMatchObject({
      name: 'CanonicalDisplayError',
      code: 'closed',
    });
    await expect(client.attach('ws-1')).rejects.toMatchObject({
      name: 'CanonicalDisplayError',
      code: 'closed',
    });
    assertNoForbiddenMethods(fake.requests, fake.notifications);
  });

  it('refuses a Wasm call envelope trying to invoke a forbidden method', async () => {
    const fake = createFakeTransport((method, _params, _opts, deferred) => {
      if (method === METHOD_WORKSPACE_ATTACH) {
        deferred.resolve({
          scopeId: 5,
          workspaceId: 'ws-1',
          capabilities: { history: true },
        });
      }
    });
    const { wasm } = createFakeWasmModule({ watchMethodOverride: METHOD_CLIENT_EXECUTE });
    const client = createCanonicalDisplayClient({ transport: fake.transport, wasm });
    await client.attach('ws-1');

    await expect(
      client.watch({ kind: 'history' }, { at: 'tail', rows: 5, bytes: 1024 }, () => {})
    ).rejects.toBeInstanceOf(CanonicalDisplayError);

    expect(fake.requests.map((r) => r.method)).toEqual([METHOD_WORKSPACE_ATTACH]);
    assertNoForbiddenMethods(fake.requests, fake.notifications);
  });
});

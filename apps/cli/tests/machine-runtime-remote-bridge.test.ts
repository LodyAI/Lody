import { describe, expect, it, vi } from 'vitest';
import { MachineRuntime, type MachineRuntimeOptions } from '../src/lib/machine-runtime';
import type { Logger } from '../src/utils/logger';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const createHarness = (encrypted = false) => {
  // Stateful shared-resource model: attach/detach flip the same booleans the
  // real LoroDocumentManager transport + MessageHandler backfill gate flip.
  const state = { transportAttached: false, backfillEnabled: false };
  let registrationActive = false;
  const workspaceDocument = {
    attachRemoteStreamsTransport: vi.fn(async () => {
      state.transportAttached = true;
    }),
    detachRemoteStreamsTransport: vi.fn(async () => {
      state.transportAttached = false;
    }),
  };
  const handler = {
    activateRemoteServices: vi.fn(() => {
      registrationActive = true;
    }),
    pauseMachineAccessRegistration: vi.fn(() => {
      registrationActive = false;
    }),
    enableRemoteBackfillAndScan: vi.fn(async () => {
      state.backfillEnabled = true;
    }),
    disableRemoteBackfill: vi.fn(() => {
      state.backfillEnabled = false;
    }),
    recheckPendingSessionAccess: vi.fn(() => {}),
    cancelActiveTurnsForRemoteRevocation: vi.fn(async () => {}),
  };
  const runtime = new MachineRuntime({
    sessionManagerFactory: () => {
      throw new Error('not used');
    },
    workspaceDocument: workspaceDocument as never,
    handlerConfig: {
      token: 'token',
      encryptedWorkspace: encrypted,
      workspaceId: 'workspace',
      machineId: 'machine',
      userId: 'owner',
    } as never,
    logger: createSilentLogger(),
  } satisfies MachineRuntimeOptions);
  (runtime as unknown as { handler: unknown }).handler = handler;
  return { runtime, workspaceDocument, handler, state, isRegistrationActive: () => registrationActive };
};

describe('MachineRuntime remote bridge transitions', () => {
  it('completes a normal attach and becomes idempotent', async () => {
    const { runtime, workspaceDocument, handler, state } = createHarness();

    expect(runtime.isRemoteBridgeAttached()).toBe(false);
    await runtime.attachRemoteBridge();
    expect(runtime.isRemoteBridgeAttached()).toBe(true);
    expect(handler.activateRemoteServices).toHaveBeenCalledTimes(1);
    expect(workspaceDocument.attachRemoteStreamsTransport).toHaveBeenCalledTimes(1);
    expect(handler.enableRemoteBackfillAndScan).toHaveBeenCalledTimes(1);
    expect(handler.recheckPendingSessionAccess).toHaveBeenCalledWith('remote-bridge-online');
    expect(state.transportAttached).toBe(true);
    expect(state.backfillEnabled).toBe(true);

    await runtime.attachRemoteBridge();
    expect(workspaceDocument.attachRemoteStreamsTransport).toHaveBeenCalledTimes(1);
    expect(handler.activateRemoteServices).toHaveBeenCalledTimes(1);
  });

  it('a revoke queued behind an in-flight attach leaves the bridge detached and backfill off', async () => {
    const { runtime, workspaceDocument, handler, state } = createHarness();
    const streamsAttach = deferred<void>();
    workspaceDocument.attachRemoteStreamsTransport.mockImplementation(async () => {
      await streamsAttach.promise;
      state.transportAttached = true;
    });

    const attach = runtime.attachRemoteBridge();
    const revoke = runtime.handleRemoteAccessRevoked();
    streamsAttach.resolve();
    await attach;
    await revoke;

    // Serialized: the revoke body ran after the attach body, so the net state
    // is detached with backfill authorization off (S5 撤权不上传).
    expect(state.transportAttached).toBe(false);
    expect(state.backfillEnabled).toBe(false);
    expect(handler.cancelActiveTurnsForRemoteRevocation).toHaveBeenCalledTimes(1);
    const lastDisable = handler.disableRemoteBackfill.mock.invocationCallOrder.at(-1) ?? 0;
    const enableOrder = handler.enableRemoteBackfillAndScan.mock.invocationCallOrder.at(-1) ?? 0;
    expect(lastDisable).toBeGreaterThan(enableOrder);

    // Not wedged: a fresh attach re-attaches end-to-end.
    await runtime.attachRemoteBridge();
    expect(state.transportAttached).toBe(true);
    expect(state.backfillEnabled).toBe(true);
  });

  it('a detach queued behind an in-flight attach nets out detached (offline debounce path)', async () => {
    const { runtime, workspaceDocument, state, isRegistrationActive } = createHarness();
    const streamsAttach = deferred<void>();
    workspaceDocument.attachRemoteStreamsTransport.mockImplementation(async () => {
      await streamsAttach.promise;
      state.transportAttached = true;
    });

    const attach = runtime.attachRemoteBridge();
    const detach = runtime.detachRemoteBridge();
    streamsAttach.resolve();
    await attach;
    await detach;

    expect(runtime.isRemoteBridgeAttached()).toBe(false);
    expect(state.transportAttached).toBe(false);
    expect(state.backfillEnabled).toBe(false);
    expect(isRegistrationActive()).toBe(false);

    await runtime.attachRemoteBridge();
    expect(state.transportAttached).toBe(true);
    expect(state.backfillEnabled).toBe(true);
    expect(isRegistrationActive()).toBe(true);
  });

  it('pauses machine access registration on detach/revoke and re-activates on next attach', async () => {
    const { runtime, workspaceDocument, handler, isRegistrationActive } = createHarness();
    workspaceDocument.attachRemoteStreamsTransport.mockRejectedValueOnce(
      new Error('streams unavailable')
    );

    await expect(runtime.attachRemoteBridge()).rejects.toThrow('streams unavailable');
    expect(runtime.isRemoteBridgeAttached()).toBe(false);

    // Retry after failed attach re-runs activateRemoteServices rather than staying locked out.
    await runtime.attachRemoteBridge();
    expect(runtime.isRemoteBridgeAttached()).toBe(true);
    expect(isRegistrationActive()).toBe(true);
    expect(handler.activateRemoteServices).toHaveBeenCalledTimes(2);

    await runtime.detachRemoteBridge();
    expect(isRegistrationActive()).toBe(false);

    await runtime.attachRemoteBridge();
    expect(isRegistrationActive()).toBe(true);
    expect(handler.activateRemoteServices).toHaveBeenCalledTimes(3);
  });
});

const sorbetRemoteRequests = {
  'sorbet/credentials-list': { configId: 'config' },
  'sorbet/credentials-logout': { configId: 'config', providerId: '提供商 / 账户' },
  'sorbet/providers-list': { configId: 'config' },
  'sorbet/providers-update': {
    configId: 'config',
    providerId: 'gateway',
    provider: { name: 'Gateway', protocol: 'openai-responses', baseUrl: 'https://e.test' },
  },
  'sorbet/providers-delete': { configId: 'config', providerId: 'gateway' },
  'sorbet/models-list': { configId: 'config' },
} as const;

it.each(Object.keys(sorbetRemoteRequests) as Array<keyof typeof sorbetRemoteRequests>)(
  'rejects %s at encrypted remote ingress before dispatch',
  async (method) => {
    const { runtime, handler } = createHarness(true);
    const dispatched: unknown[] = [];
    Object.assign(handler, {
      handleLocalMachineRpc: async (request: unknown) => {
        dispatched.push(request);
        return { ok: true };
      },
    });
    const request = {
      method,
      workspaceId: 'workspace',
      machineId: 'machine',
      params: sorbetRemoteRequests[method],
    } as import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest;
    await expect(runtime.handleEncryptedFeatureRpc(request)).rejects.toThrow(
      'e2ee_feature_unavailable'
    );
    expect(dispatched).toEqual([]);
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    Object.assign(handler, {
      handleLocalMachineRpc: async (_request: unknown, signal?: AbortSignal) => {
        receivedSignal = signal;
        return { ok: true };
      },
    });
    // Shared members are refused before dispatch even with a full context;
    // only the verified machine owner reaches the local handler.
    await expect(
      runtime.handleEncryptedFeatureRpc(request, {
        requestId: 'request',
        expiresAt: 1,
        signal: controller.signal,
      })
    ).rejects.toThrow('Verified machine owner required');
    await expect(
      runtime.handleEncryptedFeatureRpc(request, {
        requestId: 'request',
        expiresAt: 1,
        signal: controller.signal,
        machineOwner: true,
      })
    ).resolves.toEqual({ ok: true });
    controller.abort();
    expect(receivedSignal?.aborted).toBe(true);
  }
);

it('restricts encrypted machine/git-host-control list-github-prs to the verified machine owner while passing fail-closed owner flag for list-gitlab-mrs', async () => {
  const { runtime, handler } = createHarness(true);
  const calls: Array<{
    action: string;
    options?: { allowMachineOwnerGitHubCredentials?: boolean };
  }> = [];
  Object.assign(handler, {
    handleLocalMachineRpc: async (
      request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest,
      _signal?: AbortSignal,
      options?: { allowMachineOwnerGitHubCredentials?: boolean }
    ) => {
      if (request.method === 'machine/git-host-control') {
        calls.push({ action: request.params.action, options });
      }
      return { ok: true, result: { type: 'machine/git-host-control', ok: true, pullRequests: [] } };
    },
  });

  const githubRequest = {
    method: 'machine/git-host-control' as const,
    workspaceId: 'workspace',
    machineId: 'machine',
    params: { action: 'list-github-prs' as const, repoFullName: 'LodyAI/Lody' },
  };
  const gitlabRequest = {
    method: 'machine/git-host-control' as const,
    workspaceId: 'workspace',
    machineId: 'machine',
    params: {
      action: 'list-gitlab-mrs' as const,
      remoteRepo: {
        provider: 'gitlab' as const,
        baseUrl: 'https://gitlab.com',
        repoPath: 'team/app',
      },
    },
  };

  await expect(runtime.handleEncryptedFeatureRpc(githubRequest)).rejects.toThrow(
    'e2ee_feature_unavailable'
  );

  const controller = new AbortController();
  const nonOwnerRes = await runtime.handleEncryptedFeatureRpc(githubRequest, {
    requestId: 'req-non-owner',
    requesterDevice: 'member-device',
    expiresAt: Date.now() + 60_000,
    signal: controller.signal,
    machineOwner: false,
  });
  expect(nonOwnerRes).toEqual({
    ok: false,
    code: 'e2ee_machine_not_owned',
    error: 'Verified machine owner required',
  });
  expect(calls).toEqual([]);

  const ownerRes = await runtime.handleEncryptedFeatureRpc(githubRequest, {
    requestId: 'req-owner',
    requesterDevice: 'owner-device',
    expiresAt: Date.now() + 60_000,
    signal: controller.signal,
    machineOwner: true,
  });
  expect(ownerRes).toMatchObject({ ok: true });
  expect(calls[0]).toEqual({
    action: 'list-github-prs',
    options: { allowMachineOwnerGitHubCredentials: true },
  });

  const sharedGitLabRes = await runtime.handleEncryptedFeatureRpc(gitlabRequest, {
    requestId: 'req-shared-gitlab',
    requesterDevice: 'member-device',
    expiresAt: Date.now() + 60_000,
    signal: controller.signal,
    machineOwner: false,
  });
  expect(sharedGitLabRes).toMatchObject({ ok: true });
  expect(calls[1]).toEqual({
    action: 'list-gitlab-mrs',
    options: { allowMachineOwnerGitHubCredentials: false },
  });
});

it('restricts encrypted machine/bot-triggers to the verified machine owner and passes verified actor identity', async () => {
  const { runtime, handler } = createHarness(true);
  const calls: Array<{
    sessionId: string;
    kind: string;
    verifiedActorUserId?: string;
  }> = [];
  Object.assign(handler, {
    handleLocalMachineRpc: async (
      request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest,
      _signal?: AbortSignal,
      options?: { allowMachineOwnerGitHubCredentials?: boolean; verifiedActorUserId?: string }
    ) => {
      if (request.method === 'machine/bot-triggers') {
        calls.push({
          sessionId: request.params.sessionId,
          kind: request.params.action.kind,
          verifiedActorUserId: options?.verifiedActorUserId,
        });
      }
      return {
        ok: true,
        result: {
          type: 'session/bot-triggers_response',
          sessionId: 'bot-session-1',
          ok: true,
        },
      };
    },
  });

  const request = {
    method: 'machine/bot-triggers' as const,
    workspaceId: 'workspace',
    machineId: 'machine',
    params: {
      sessionId: 'bot-session-1' as import('@lody/shared').SessionId,
      action: { kind: 'status' as const },
    },
  };

  // Fails closed without an E2EE verified context.
  await expect(runtime.handleEncryptedFeatureRpc(request)).rejects.toThrow(
    'e2ee_feature_unavailable'
  );

  // Refuses shared workspace non-owner member.
  const controller = new AbortController();
  await expect(
    runtime.handleEncryptedFeatureRpc(request, {
      requestId: 'req-member',
      requesterDevice: 'member-device',
      expiresAt: Date.now() + 60_000,
      signal: controller.signal,
      machineOwner: false,
      requester: {
        accountId: 'member-user',
        executionUserId: 'member-user',
        personalDevice: true,
      },
    })
  ).rejects.toThrow('Verified machine owner required');

  // Refuses missing requester provenance even if machineOwner flag were set.
  await expect(
    runtime.handleEncryptedFeatureRpc(request, {
      requestId: 'req-missing-requester',
      requesterDevice: 'owner-device',
      expiresAt: Date.now() + 60_000,
      signal: controller.signal,
      machineOwner: true,
    })
  ).rejects.toThrow('Verified machine owner required');

  // Refuses mismatched requester accountId even if machineOwner flag were set.
  await expect(
    runtime.handleEncryptedFeatureRpc(request, {
      requestId: 'req-wrong-account',
      requesterDevice: 'other-device',
      expiresAt: Date.now() + 60_000,
      signal: controller.signal,
      machineOwner: true,
      requester: {
        accountId: 'other-user',
        executionUserId: 'other-user',
        personalDevice: true,
      },
    })
  ).rejects.toThrow('Verified machine owner required');
  expect(calls).toEqual([]);

  // Allows verified machine owner and forwards verifiedActorUserId.
  const ownerRes = await runtime.handleEncryptedFeatureRpc(request, {
    requestId: 'req-owner',
    requesterDevice: 'owner-device',
    expiresAt: Date.now() + 60_000,
    signal: controller.signal,
    machineOwner: true,
    requester: {
      accountId: 'owner',
      executionUserId: 'owner',
      personalDevice: true,
    },
  });
  expect(ownerRes).toMatchObject({ ok: true });
  expect(calls).toEqual([
    {
      sessionId: 'bot-session-1',
      kind: 'status',
      verifiedActorUserId: 'owner',
    },
  ]);
});

it('admits encrypted file and preview features through machine dispatch while rejecting foreign routing and requester identity', async () => {
  const { runtime, handler } = createHarness(true);
  const files = new Map<string, string>();
  Object.assign(handler, {
    handleLocalMachineRpc: async (
      request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest
    ) => {
      if (request.method === 'code-collab/save-text' && request.params.text.encoding === 'plain')
        files.set(request.params.path, request.params.text.text);
      return { ok: true, result: { status: 'ok' } };
    },
  });
  const request = {
    workspaceId: 'workspace',
    machineId: 'machine',
    method: 'code-collab/save-text' as const,
    params: {
      sessionId: 'session',
      requestedByUserId: 'owner',
      path: 'private.ts',
      baseDigest: 'sha256:' + '11'.repeat(32),
      text: { encoding: 'plain' as const, text: 'private contents', rawBytes: 16 },
    },
  };
  await runtime.handleEncryptedFeatureRpc(request);
  expect(files.get('private.ts')).toBe('private contents');
  await expect(
    runtime.handleEncryptedFeatureRpc({ ...request, workspaceId: 'other' })
  ).rejects.toThrow('e2ee_feature_scope');
  await expect(
    runtime.handleEncryptedFeatureRpc({
      ...request,
      params: { ...request.params, requestedByUserId: 'other', path: 'foreign.ts' },
    })
  ).rejects.toThrow('e2ee_feature_requester');
  expect([...files.keys()]).toEqual(['private.ts']);
});

it('forks for the verified signer, owner or shared member, never a claimed requester', async () => {
  const { runtime, handler } = createHarness(true);
  const forks: unknown[] = [];
  Object.assign(handler, {
    handleEncryptedSessionFork: async (spec: unknown, executionRequesterUserId: string) => {
      forks.push({ spec, executionRequesterUserId });
      return { ok: true, result: { status: 'ok' } };
    },
    handleLocalMachineRpc: async () => {
      throw new Error('encrypted fork bypassed its verified identity');
    },
  });
  const request = {
    workspaceId: 'workspace',
    machineId: 'machine',
    method: 'session/fork' as const,
    params: {
      sourceSessionId: 'session',
      sourceTurnId: 'assistant-1',
      targetSessionId: 'target',
      requestedByUserId: 'member-account',
    },
  };
  const context = (requester?: { accountId: string; executionUserId: string }) => ({
    requestId: 'b'.repeat(32),
    requesterDevice: 'c'.repeat(64),
    expiresAt: Date.now() + 60_000,
    signal: new AbortController().signal,
    ...(requester ? { requester } : {}),
  });
  const member = { accountId: 'member-account', executionUserId: 'e2ee-member:aa' };
  await runtime.handleEncryptedFeatureRpc(request, context(member));
  expect(forks).toEqual([{ spec: request.params, executionRequesterUserId: 'e2ee-member:aa' }]);
  // The request may not name anyone but its signer, and an unverified signer never forks.
  await expect(
    runtime.handleEncryptedFeatureRpc(
      { ...request, params: { ...request.params, requestedByUserId: 'owner' } },
      context(member)
    )
  ).rejects.toThrow('e2ee_feature_requester');
  await expect(runtime.handleEncryptedFeatureRpc(request, context())).rejects.toThrow(
    'e2ee_feature_requester'
  );
  expect(forks).toHaveLength(1);

  const work: unknown[] = [];
  Object.assign(handler, {
    handleEncryptedSessionWork: async (input: unknown, requester: unknown) => {
      work.push({ input, requester });
      return { ok: true };
    },
  });
  const cancel = {
    workspaceId: 'workspace',
    machineId: 'machine',
    method: 'session/cancel' as const,
    params: { sessionId: 'session', turnId: 'assistant-1' },
  };
  await expect(runtime.handleEncryptedFeatureRpc(cancel, context())).rejects.toThrow(
    'e2ee_feature_requester'
  );
  await runtime.handleEncryptedFeatureRpc(cancel, context(member));
  expect(work).toEqual([{ input: cancel, requester: member }]);

  const previewStatus = {
    workspaceId: 'workspace',
    machineId: 'machine',
    method: 'session/preview-status' as const,
    params: { sessionId: 'session', requestedByUserId: 'member-account' },
  };
  await expect(runtime.handleEncryptedFeatureRpc(previewStatus, context())).rejects.toThrow(
    'e2ee_feature_requester'
  );
  await runtime.handleEncryptedFeatureRpc(previewStatus, context(member));
  expect(work).toEqual([
    { input: cancel, requester: member },
    { input: previewStatus, requester: member },
  ]);
});

it('requires live verified authority for encrypted ACP interaction routing', async () => {
  const { runtime, handler } = createHarness(true);
  const request = {
    workspaceId: 'workspace',
    machineId: 'machine',
    method: 'machine/acp-interaction' as const,
    params: { action: 'poll' as const, interactionRequestId: 'a'.repeat(32) },
  };
  const controller = new AbortController();
  const context = {
    requestId: 'b'.repeat(32),
    requesterDevice: 'c'.repeat(64),
    expiresAt: Date.now() + 60_000,
    signal: new AbortController().signal,
  };
  const received: unknown[] = [];
  Object.assign(handler, {
    handleEncryptedAcpInteraction: async (input: unknown, verified: unknown) => {
      received.push({ input, verified });
      return { ok: true };
    },
  });
  await expect(runtime.handleEncryptedFeatureRpc(request, context)).rejects.toThrow(
    'e2ee_feature_unavailable'
  );
  await expect(
    runtime.handleEncryptedFeatureRpc(request, {
      ...context,
      authority: { signal: controller.signal, isCurrent: () => false },
    })
  ).rejects.toThrow('e2ee_feature_unavailable');
  const verified = { ...context, authority: { signal: controller.signal, isCurrent: () => true } };
  await expect(runtime.handleEncryptedFeatureRpc(request, verified)).resolves.toEqual({ ok: true });
  expect(received).toEqual([{ input: request, verified }]);
  controller.abort();
  await expect(runtime.handleEncryptedFeatureRpc(request, verified)).rejects.toThrow(
    'e2ee_feature_unavailable'
  );
});

it('keeps account memory providers off the encrypted feature ingress', async () => {
  const { runtime, handler } = createHarness(true);
  const dispatched: unknown[] = [];
  Object.assign(handler, {
    handleLocalMachineRpc: async (request: unknown) => {
      dispatched.push(request);
      return { ok: true, result: { type: 'machine/memory', status: 'ready', memories: [] } };
    },
  });
  const base = {
    workspaceId: 'workspace',
    machineId: 'machine',
    method: 'machine/memory' as const,
  };
  for (const params of [
    { action: 'list' as const, providerId: 'everme' },
    { action: 'signIn' as const, providerId: 'everme' },
    { action: 'install' as const, providerId: 'everme' },
    { action: 'connect' as const, providerId: 'everme', targets: ['codex'] },
  ])
    await expect(runtime.handleEncryptedFeatureRpc({ ...base, params })).rejects.toThrow(
      'e2ee_feature_unavailable'
    );
  expect(dispatched).toEqual([]);
  const identity = { ...base, params: { action: 'list' as const, providerId: 'nowledge-mem' } };
  await runtime.handleEncryptedFeatureRpc(identity);
  expect(dispatched).toEqual([identity]);
});

it.each(['ios-simulator/control', 'ios-simulator/agent-control'] as const)(
  'allows local %s in an encrypted workspace while keeping ordinary turn dispatch blocked',
  async (method) => {
    const { runtime, handler, state } = createHarness(true);
    const dispatched: unknown[] = [];
    const response = {
      type: 'ios-simulator/control_response' as const,
      sessionId: 'session',
      success: true,
      devices: [],
    };
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    Object.assign(handler, {
      handleLocalMachineRpc: async (request: unknown, signal?: AbortSignal) => {
        dispatched.push(request);
        receivedSignal = signal;
        return response;
      },
    });
    const routing = { workspaceId: 'workspace', machineId: 'machine' };
    const params = { sessionId: 'session', command: { action: 'list' as const } };
    const request =
      method === 'ios-simulator/control'
        ? { ...routing, method, params: { ...params, requestedByUserId: 'owner' } }
        : { ...routing, method, params };
    await expect(runtime.dispatchLocalMachineRpc(request, controller.signal)).resolves.toEqual(
      response
    );
    expect(dispatched).toEqual([request]);
    controller.abort();
    expect(receivedSignal?.aborted).toBe(true);
    await expect(
      runtime.dispatchLocalMachineRpc({
        ...routing,
        method: 'session/dispatch-turn',
        params: {
          sessionId: 'session',
          userTurnId: 'turn',
          userId: 'owner',
          timestamp: '2026-11-23T00:00:00Z',
          inputConfig: {},
        },
      })
    ).rejects.toThrow('e2ee_feature_unavailable');
    expect(dispatched).toEqual([request]);
    expect(runtime.isRemoteBridgeAttached()).toBe(false);
    expect(state).toEqual({ transportAttached: false, backfillEnabled: false });
  }
);

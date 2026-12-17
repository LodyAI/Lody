import { onTestFinished } from 'vitest';
import { internalExtensions } from '../internal';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import { z } from 'zod';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Registry, type PluginRuntime } from '../plugin-runtime';
import { expect, it } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import type { MachineId, SessionId, WorkspaceId } from '@lody/shared';
import { bindPluginToolMcp } from './plugin-tool-mcp';

it('only lists registered tools to the launched MCP client while its captured turn is active', async () => {
  let active = true;
  const registry = {
    sessionTools: () => [
      {
        name: 'plugin__test__echo',
        description: 'Echo',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ],
    invokeSessionTool: () => Effect.die('unexpected call'),
  } satisfies Pick<typeof Registry.Service, 'sessionTools' | 'invokeSessionTool'>;
  const runtime = ManagedRuntime.make(Layer.succeed(Registry, registry as typeof Registry.Service));
  const binding = await bindPluginToolMcp(
    runtime as unknown as PluginRuntime,
    {
      sessionId: 'session',
      userId: 'user',
      isCurrent: () => active,
      executeHostCall: async () => {
        throw Error('unexpected command');
      },
    },
    async () => {
      throw Error('unexpected custody');
    }
  );
  const list = async (authorization: string) =>
    fetch(binding.entry.url, {
      method: 'POST',
      headers: {
        authorization,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
  try {
    expect((await list('Bearer session')).status).toBe(403);
    const token = binding.entry.headers[0]!.value;
    const response = await list(token);
    expect(response.status).toBe(200);
    expect((await response.json()).result.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'plugin__test__echo' })])
    );
    active = false;
    expect((await list(token)).status).toBe(403);
  } finally {
    await binding.release();
    await runtime.dispose();
  }
});

it('dispatches a shared turn through MCP and the internal host without lending its captured authority to a later turn', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises'),
    { join } = await import('node:path'),
    { tmpdir } = await import('node:os');
  const { makePluginRuntime } = await import('../plugin-runtime'),
    { encryptedPluginDispatch } = await import('../machine-host-port'),
    { composeMachineHostDispatch } = await import('./daemon-command-executor');
  const { MessageHandler } = await import('../../lib/message-handler');
  const root = await mkdtemp(join(tmpdir(), 'lody-tool-dispatch-')),
    directory = join(root, 'generations', crypto.randomUUID()),
    entry = join(directory, 'tool.mjs');
  const workspaceId = 'workspace',
    machineId = 'machine',
    sessionId = 'session',
    projectId = 'project',
    userId = 'e2ee-member:fixture';
  const daemon = makePluginRuntime(
    root,
    workspaceId,
    machineId,
    () => {},
    undefined,
    encryptedPluginDispatch(composeMachineHostDispatch())
  );
  let sourceTurnId = 'first',
    revoked = false,
    endDuringSign = false,
    spent = 0;
  const queued: { derivedFrom: unknown; userId: string }[] = [];
  const doc = {
    getMetaState: async () => ({
      machineId,
      project: { kind: 'local', localProjectId: projectId },
      cliType: 'builtin',
      agentType: 'codex',
    }),
    pushMessageQueue: async (row: (typeof queued)[number]) => {
      queued.push(row);
    },
    handle: { doc: { frontiers: () => [] } },
  };
  const handler = Object.assign(Object.create(MessageHandler.prototype), {
    workspaceId,
    machineId,
    resolveSessionExecutionScope: async () => [projectId],
    encryptedExecution: {
      authorizePluginToolRoot: (r: { userTurnId: string }) =>
        Effect.succeed(
          r.userTurnId === sourceTurnId
            ? { device: 'device', userId, isCurrent: () => !revoked }
            : undefined
        ),
    },
    executionService: {
      getEncryptedControlPrincipal: () => ({
        kind: 'member',
        requesterDevice: 'device',
        localProjectIds: [projectId],
      }),
      reserveEncryptedDerivation: () => ++spent <= 20,
    },
    workspaceDocument: {
      getOrCreateSessionDoc: async () => doc,
      repo: {
        getDocMeta: async () => ({ meta: await doc.getMetaState() }),
        upsertDocMeta: async () => {},
      },
      signMachineInput: async () => {
        if (endDuringSign) sourceTurnId = 'second';
        return 'fixture-signature';
      },
    },
  });
  const bindings: Awaited<ReturnType<typeof bindPluginToolMcp>>[] = [];
  const mount = async (id: string) => {
    const turn = {
      turnId: `assistant-${id}`,
      sourceTurnId: id,
      userId,
      sessionId,
      projectId,
      isCurrent: () => sourceTurnId === id,
    };
    const binding = await bindPluginToolMcp(
      daemon,
      {
        ...turn,
        executeHostCall: (call, signal) =>
          handler.executeLivePluginTool(sessionId, turn, call, signal),
      },
      async (toolCallId, signal) => ({
        documents: { pluginResultRepository: root },
        sessionId,
        turnId: id,
        toolCallId,
        signal,
        authorize: async () => {},
        history: {
          getMetaState: async () => ({ id: sessionId }),
          readTurn: async () => ({ state: 'ready', turn: { role: 'assistant' } }),
          applyAgentBatch: async () => {},
          flushLocalWrites: async () => {},
        } as unknown as import('../../session/session-backend').SessionBackend,
      })
    );
    bindings.push(binding);
    return async () => {
      const r = await fetch(binding.entry.url, {
        method: 'POST',
        headers: {
          authorization: binding.entry.headers[0]!.value,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'plugin__fixture__send', arguments: {} },
        }),
      });
      return r.status === 403 ? 'inactive' : (await r.json()).result.isError ? 'denied' : 'ok';
    };
  };
  try {
    await mkdir(directory, { recursive: true });
    const previousDefinition = internalExtensions.get('fixture');
    onTestFinished(() => {
      if (previousDefinition) internalExtensions.set('fixture', previousDefinition);
      else internalExtensions.delete('fixture');
    });
    internalExtensions.set('fixture', {
      manifest: {
        id: 'fixture',
        title: 'Fixture',
        version: '1.0.0',
        machine: 'internal',
        permissions: ['sessions.write'],
      },
      skills: {},
      roles: {},
      machine: defineMachinePlugin((m) =>
        m.tool({ kind: 'tool', id: 'send', input: z.object({}), output: z.unknown() }, (ctx) =>
          ctx.lody.sessions.send(ctx.session, { prompt: 'hello' })
        )
      ),
    });
    await writeFile(
      join(root, 'catalog.json'),
      JSON.stringify([
        {
          source: directory,
          enabled: true,
          dev: false,
          current: {
            provenance: { kind: 'builtin' },
            directory,
            machineEntry: entry,
            machineDigest: 'aa'.repeat(32),
            manifest: {
              id: 'fixture',
              title: 'Fixture',
              version: '1.0.0',
              sdk: '^1.0.0',
              machine: 'tool.mjs',
              permissions: ['sessions.write'],
            },
          },
        },
      ])
    );
    await daemon.runPromise(Effect.flatMap(Registry, (r) => r.start));
    const first = await mount('first');
    expect(await first()).toBe('ok');
    expect(queued[0]).toMatchObject({ derivedFrom: { sessionId, userTurnId: 'first' }, userId });
    revoked = true;
    expect(await first()).toBe('denied');
    revoked = false;
    endDuringSign = true;
    expect(await first()).toBe('denied');
    expect(await first()).toBe('inactive');
    expect(queued).toHaveLength(1);
    endDuringSign = false;
    const second = await mount('second');
    spent = 19;
    expect(await second()).toBe('ok');
    expect(await second()).toBe('denied');
    expect(queued).toHaveLength(2);
    expect(queued[1]?.derivedFrom).toEqual({ sessionId, userTurnId: 'second' });
  } finally {
    for (const b of bindings) await b.release();
    await daemon.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('fails closed on encrypted sessionRespondInteraction in both live plugin tools and declared workflows', async () => {
  const { MessageHandler } = await import('../../lib/message-handler');
  const { resolveDeclaredWorkflow } = await import('./declared-workflow');
  const workspaceId = 'ws-enc-perm' as import('@lody/shared').WorkspaceId;
  const machineId = 'machine-enc-perm' as import('@lody/shared').MachineId;
  const sessionId = 'sess-enc-perm' as import('@lody/shared').SessionId;
  const projectId = 'proj-enc-perm';
  const userId = 'e2ee-member:fixture';
  let respondPermissionCalls = 0;

  const meta = {
    id: sessionId,
    machineId,
    project: { kind: 'local' as const, localProjectId: projectId },
    cliType: 'builtin',
    agentType: 'codex',
  };
  const doc = {
    getMetaState: async () => meta,
    sessionData: {
      commands: {
        respondPermission: async () => {
          respondPermissionCalls += 1;
          return true;
        },
      },
    },
  };
  const handler = Object.assign(Object.create(MessageHandler.prototype), {
    workspaceId,
    machineId,
    resolveSessionExecutionScope: async () => [projectId],
    encryptedExecution: {
      authorizePluginToolRoot: () =>
        Effect.succeed({ device: 'device', userId, isCurrent: () => true }),
    },
    executionService: {
      getEncryptedControlPrincipal: () => ({
        kind: 'member',
        requesterDevice: 'device',
        localProjectIds: [projectId],
      }),
      reserveEncryptedDerivation: () => true,
    },
    workspaceDocument: {
      getOrCreateSessionDoc: async () => doc,
      repo: { getDocMeta: async () => ({ meta }) },
    },
  });

  await expect(
    handler.executeLivePluginTool(
      sessionId,
      {
        turnId: 'assistant-1',
        sourceTurnId: 'user-1',
        userId,
        sessionId,
        projectId,
        isCurrent: () => true,
      },
      {
        pluginId: 'fixture',
        instanceId: 1,
        workspaceId,
        machineId,
        op: 'lody.execute',
        origin: {
          type: 'invoke',
          frame: {
            kind: 'tool',
            actorUserId: userId,
            target: { workspaceId, machineId, projectId, sessionId },
          },
        },
        payload: {
          descriptorId: 'sessionRespondInteraction',
          target: { workspaceId, machineId, projectId, sessionId },
          input: {
            requestId: 'req-1',
            outcome: { outcome: 'selected', optionId: 'allow_once' },
            turnId: 'assistant-1',
          },
        },
      },
      new AbortController().signal
    )
  ).rejects.toMatchObject({ code: 'forbidden' });

  const workflow = resolveDeclaredWorkflow({
    workspaceId,
    machineId,
    manager: {
      isEncryptedWorkspace: () => true,
      repo: { getDocMeta: async () => ({ meta }) },
      getOrCreateSessionDoc: async () => doc,
    } as unknown as import('../../lib/loro/doc').LoroDocumentManager,
    identity: {
      signingPublicKey: 'pk-self',
      pluginAuthoritySignal: new AbortController().signal,
      verifyDeclaredWorkflowGrant: async () => ({
        approval: {
          action: 'grant' as const,
          workspace_id: workspaceId,
          machine_id: machineId,
          plugin_id: 'fixture',
          machineDigest: 'aa'.repeat(32),
          targetDevice: 'pk-self',
          allowed_project_ids: '*',
          allowed_ops: ['sessions.respondInteraction'],
          allowed_role_ids: '*',
        },
        isCurrent: () => true,
      }),
      resolveVerifiedExecutionOriginal: () => Effect.succeed(undefined),
    } as unknown as Parameters<typeof resolveDeclaredWorkflow>[0]['identity'],
    lease: async () => ({
      signature: {} as never,
      installationId: 'inst-1',
      machineDigest: 'aa'.repeat(32),
      isCurrent: () => true,
    }),
    projectExists: async () => true,
    stopSession: async () => {},
    forkSession: async () => sessionId,
    sessionScope: async () => [projectId],
  });

  const runner = await workflow(
    {
      pluginId: 'fixture',
      instanceId: 1,
      workspaceId,
      machineId,
      op: 'lody.execute',
      origin: { type: 'event' },
      payload: {
        descriptorId: 'sessionRespondInteraction',
        target: { workspaceId, machineId, projectId, sessionId },
        input: {
          requestId: 'req-1',
          outcome: { outcome: 'selected', optionId: 'allow_once' },
          turnId: 'assistant-1',
        },
      },
    } as never,
    new AbortController().signal
  );
  expect(runner).toBeTypeOf('function');
  await expect(runner!()).rejects.toMatchObject({ code: 'forbidden' });
  expect(respondPermissionCalls).toBe(0);
});

it('verifies declared workflow originTurn lineage from Roost backend when encrypted parent session uses Roost', async () => {
  const { resolveDeclaredWorkflow } = await import('./declared-workflow');
  const { E2EE_INTENT_KIND, encodeE2eeIntentRecord } = await import('@lody/shared');

  const workspaceId = 'ws-roost-lineage' as WorkspaceId;
  const machineId = 'machine-roost-lineage' as MachineId;
  const projectId = 'proj-roost-lineage';
  const parentSessionId = '11111111-1111-4111-8111-111111111111' as SessionId;
  const childSessionId = '22222222-2222-4222-8222-222222222222' as SessionId;
  const originTurnId = 'user-origin-roost-1';
  const memberIntent = encodeE2eeIntentRecord({
    kind: E2EE_INTENT_KIND.memberInput,
    signerDeviceId: new Uint8Array(32).fill(1),
    ledgerPosition: 1,
    ledgerHead: new Uint8Array(32).fill(2),
    signature: new Uint8Array(96).fill(3),
  });
  const roostUserTurn = {
    id: originTurnId,
    role: 'user',
    timestamp: '2026-12-07T00:00:00.000Z',
    items: [{ type: 'text', text: 'Signed Roost member input' }],
    e2eeIntent: memberIntent,
  };
  let readTurnCalls = 0;
  let verifySourceRead: Record<string, unknown> | undefined;
  let appendedChildTurn: Record<string, unknown> | undefined;
  const parentDoc = {
    handle: { doc: new LoroDoc() }, // Control-plane Loro history is intentionally empty for Roost.
    getSessionBackend: () => ({
      kind: 'roost' as const,
      readTurn: async (id: string) => {
        readTurnCalls += 1;
        return id === originTurnId
          ? { state: 'ready' as const, turn: roostUserTurn }
          : { state: 'missing' as const };
      },
    }),
  };
  const childDoc = {
    sessionId: childSessionId,
    isDestroyed: false,
    handle: { doc: new LoroDoc() },
    getMetaState: async () => undefined,
    sessionData: {
      history: {
        readTurn: async () => ({ state: 'missing' as const }),
      },
    },
    appendUserTurn: async (entry: Record<string, unknown>) => {
      appendedChildTurn = entry;
    },
  };
  const parentMeta = {
    id: parentSessionId,
    machineId,
    historyBackend: 'roost' as const,
    project: { kind: 'local' as const, localProjectId: projectId },
  };
  const workflow = resolveDeclaredWorkflow({
    workspaceId,
    machineId,
    manager: {
      isEncryptedWorkspace: () => true,
      pluginWorkflows: async () => [],
      repo: { getDocMeta: async () => ({ meta: parentMeta, deleted: false }) },
      getOrCreateSessionDoc: async (sid: SessionId) =>
        sid === parentSessionId ? parentDoc : childDoc,
      signMachineInput: async () => 'signed-machine-intent',
      createClientPluginSession: async (
        _params: unknown,
        principal: string,
        _machineId: unknown,
        _check: unknown
      ) => ({
        type: 'plugin/session-create' as const,
        sessionId: childSessionId,
        userId: principal,
        createdAt: '2026-12-07T00:00:00.000Z',
        cliType: 'claude' as const,
        agentType: 'acp' as const,
        archived: false,
      }),
    } as unknown as import('../../lib/loro/doc').LoroDocumentManager,
    identity: {
      signingPublicKey: 'pk-self',
      pluginAuthoritySignal: new AbortController().signal,
      verifyDeclaredWorkflowGrant: async () => ({
        approval: {
          action: 'grant' as const,
          workspace_id: workspaceId,
          machine_id: machineId,
          plugin_id: 'fixture',
          machineDigest: 'aa'.repeat(32),
          targetDevice: 'pk-self',
          allowed_project_ids: '*',
          allowed_ops: ['sessions.create'],
          allowed_role_ids: '*',
        },
        isCurrent: () => true,
      }),
      resolveVerifiedExecutionOriginal: (
        _intent: unknown,
        source?: { readUserTurn?: (id: string) => Promise<Record<string, unknown> | undefined> }
      ) =>
        Effect.promise(async () => {
          verifySourceRead = await source?.readUserTurn?.(originTurnId);
          return {
            requesterDevice: 'dev-member',
            requesterCryptoUserId: 'user-member',
          };
        }),
    } as unknown as Parameters<typeof resolveDeclaredWorkflow>[0]['identity'],
    lease: async () => ({
      signature: {} as never,
      installationId: 'inst-1',
      machineDigest: 'aa'.repeat(32),
      isCurrent: () => true,
    }),
    projectExists: async () => true,
    stopSession: async () => {},
    forkSession: async () => parentSessionId,
    sessionScope: async () => [projectId],
  });

  const runner = await workflow(
    {
      pluginId: 'fixture',
      instanceId: 1,
      workspaceId,
      machineId,
      op: 'lody.execute',
      origin: { type: 'event' },
      payload: {
        descriptorId: 'sessionCreate',
        target: { workspaceId, machineId, projectId },
        input: {
          requestId: 'req-roost-lineage-1',
          prompt: 'Run workflow step',
          parentSession: { workspaceId, machineId, projectId, sessionId: parentSessionId },
          originTurn: {
            session: { workspaceId, machineId, projectId, sessionId: parentSessionId },
            userTurnId: originTurnId,
          },
        },
      },
    } as never,
    new AbortController().signal
  );
  expect(runner).toBeTypeOf('function');
  const result = await runner!();
  expect(result).toMatchObject({ sessionId: childSessionId });
  expect(appendedChildTurn).toMatchObject({
    id: `plugin-create:${childSessionId}`,
    e2eeIntent: 'signed-machine-intent',
  });
  expect(readTurnCalls).toBeGreaterThanOrEqual(6);
  expect(verifySourceRead).toEqual(roostUserTurn);
});

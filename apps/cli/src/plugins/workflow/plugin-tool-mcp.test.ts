import { onTestFinished } from 'vitest';
import { internalExtensions } from '../internal';
import { defineMachinePlugin } from '@lody/plugin-sdk/machine';
import { z } from 'zod';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Registry, type PluginRuntime } from '../plugin-runtime';
import { expect, it } from 'vitest';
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

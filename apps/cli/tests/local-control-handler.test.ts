import { AUTOMATION_CONTROL_PATH } from '@lody/shared/automations';
import { createHash, randomUUID } from 'node:crypto';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import * as encryptedWorkspace from '../src/lib/e2ee/workspace-legacy';
import {
  LOCAL_E2EE_PAIRING_PATH,
  LOCAL_E2EE_RESET_PATH,
  type LocalE2eeResetRequest,
  type LocalE2eePairingRequestV2 as LocalE2eePairingRequest,
} from '@lody/shared/e2ee-local-pairing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  LOCAL_MACHINE_RPC_PATH,
  LOCAL_MACHINE_RPC_PROXY_PATH,
  LocalProjectControlResponse,
  type LocalProjectControlRequest,
  LocalSessionControlRequest,
  LocalSessionControlResponse,
} from '@lody/shared';
import { LOCAL_PROJECT_CONTROL_PATH } from '@lody/shared/node/local-project-control';
import { LOCAL_SESSION_CONTROL_PATH } from '@lody/shared/node/local-ipc';
import { LocalControlHandler } from '../src/lib/local-control-handler';
import { LocalProjectControlService } from '../src/lib/local-project-control-service';
import { MessageHandler } from '../src/lib/message-handler';
import { LodyFleet } from '../src/lib/lody-fleet';
import type { Logger } from '../src/utils/logger';

// Focused mock tests: directory dispatch does not launch an agent. Isolate installed
// provider metadata; this does not validate real adapter/runtime integration.
vi.mock(
  '../../../packages/acp-extension-claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json',
  async (importOriginal) => {
    const actual = await importOriginal<{ default: Record<string, unknown> }>();
    const { default: manifest } = await import('../src/agent/claude-runtime-manifest.json');
    return { default: { ...actual.default, version: manifest.sdkVersion } };
  }
);
vi.mock(
  '../../../packages/acp-extension-claude/node_modules/@anthropic-ai/claude-agent-sdk/manifest.json',
  async (importOriginal) => {
    const actual = await importOriginal<{ default: Record<string, unknown> }>();
    const { default: manifest } = await import('../src/agent/claude-runtime-manifest.json');
    return { default: { ...actual.default, version: manifest.version } };
  }
);

const logger: Logger = {
  debug: vi.fn(),
  trace: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  setLevel: vi.fn(),
  setDebug: vi.fn(),
  child: vi.fn(() => logger),
  close: vi.fn(async () => {}),
};

const createSessionRequest = (): LocalSessionControlRequest => ({
  type: 'session/create',
  machineId: 'machine-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-1',
  acpSessionConfig: {
    prompt: 'hello',
    cliType: 'builtin',
    agentType: 'codex',
  },
  userId: 'user-1',
  userName: 'User One',
  userEmail: 'user@example.com',
});

describe('LocalControlHandler', () => {
  it('explicitly rejects code-collab/v3-* with method_unavailable without dispatching local or proxy handlers', async () => {
    vi.stubEnv('LODY_CODE_COLLAB_V3_STREAMS_READ', undefined);
    const dispatch = vi.fn(async () => ({ ok: false as const, error: 'unexpected dispatch' }));
    const handler = new LocalControlHandler({
      machineId: 'machine-1',
      logger,
      dispatchSession: vi.fn(),
      dispatchProject: vi.fn(),
      dispatchMachineRpc: dispatch,
      dispatchMachineRpcProxy: dispatch,
    });
    const send = (path: string, body: unknown) =>
      handler.handle({ path, rawBody: JSON.stringify(body), requestId: 1 });
    const unavailable = {
      status: 501,
      payload: { ok: false, code: 'method_unavailable', error: 'method_unavailable' },
    };
    const hostInstance = '0123456789abcdef0123456789abcdef';

    for (const payload of [
      {
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        method: 'code-collab/v3-context',
        params: { sessionId: 'session-1' },
      },
      {
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        method: 'code-collab/v3-query',
        params: {
          sessionId: 'session-1',
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          kind: 'dir',
          path: '',
        },
      },
      {
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        method: 'code-collab/v3-diff',
        params: {
          sessionId: 'session-1',
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          source: { kind: 'current', scope: 'uncommitted' },
        },
      },
    ]) {
      expect(await send(LOCAL_MACHINE_RPC_PATH, payload)).toEqual(unavailable);
      expect(
        await send(LOCAL_MACHINE_RPC_PROXY_PATH, {
          requesterUserId: 'user-1',
          requesterMachineId: 'machine-1',
          request: { ...payload, machineId: 'machine-2' },
        })
      ).toEqual(unavailable);
    }
    expect(dispatch).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('admits the opt-in v3 local handshake while keeping proxy requests unavailable', async () => {
    const context = {
      status: 'ok' as const,
      hostInstance: '0123456789abcdef0123456789abcdef',
      capabilityGeneration: 1,
      capabilities: { codeCollabV3LocalBrowse: 1 as const },
    };
    const handler = new LocalControlHandler({
      machineId: 'machine-1',
      logger,
      dispatchSession: vi.fn(),
      dispatchProject: vi.fn(),
      dispatchMachineRpc: async () => ({ ok: true, result: context }),
      dispatchMachineRpcProxy: async () => {
        throw new Error('must not forward v3');
      },
    });
    const request = {
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      method: 'code-collab/v3-context',
      params: { sessionId: 'session-1' },
    };
    const send = (path: string, body: unknown) =>
      handler.handle({ path, rawBody: JSON.stringify(body), requestId: 1 });
    vi.stubEnv('LODY_CODE_COLLAB_V3_STREAMS_READ', '1');
    try {
      expect(await send(LOCAL_MACHINE_RPC_PATH, request)).toEqual({
        status: 200,
        payload: { ok: true, result: context },
      });
      expect(
        await send(LOCAL_MACHINE_RPC_PROXY_PATH, {
          requesterUserId: 'user-1',
          requesterMachineId: 'machine-1',
          request: { ...request, machineId: 'machine-2' },
        })
      ).toMatchObject({ status: 501 });
      vi.stubEnv('LODY_CODE_COLLAB_V3_STREAMS_READ', '0');
      expect(await send(LOCAL_MACHINE_RPC_PATH, request)).toMatchObject({ status: 501 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not promote possession of the local socket to plugin approval', async () => {
    const applied: unknown[] = [];
    const expected = { command: { action: 'reload', pluginId: 'demo' }, encryptedWorkspaceId: 'w' };
    const handler = new LocalControlHandler({
      machineId: 'm',
      logger,
      dispatchSession: vi.fn(),
      dispatchProject: vi.fn(),
      dispatchPlugin: async (command) => {
        applied.push(command);
        return {};
      },
      dispatchMachineRpc: async () => {
        throw Error('unexpected dispatch');
      },
      approvePluginAction: async (request) =>
        JSON.stringify(request) === JSON.stringify({ machineId: 'm', ...expected }),
    });
    const send = (path: string, body: unknown) =>
      handler.handle({ path, rawBody: JSON.stringify(body), requestId: 1 });
    expect((await send('/plugin/control', expected.command)).status).toBe(400);
    expect((await send('/plugin/control', { ...expected, approved: true })).status).toBe(400);
    expect(
      (await send('/plugin/control', { ...expected, encryptedWorkspaceId: 'other' })).status
    ).toBe(403);
    expect(
      (
        await send('/plugin/control', {
          ...expected,
          command: { action: 'remove', pluginId: 'demo', purgeData: true },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await send('/machine-rpc', {
          machineId: 'm',
          workspaceId: 'w',
          method: 'plugin/control',
          params: { action: 'enable', pluginId: 'demo' },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await send('/plugin/control', {
          command: { action: 'install', sha256: 'a'.repeat(64), path: '/tmp/artifact' },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await send('/machine-rpc', {
          machineId: 'm',
          workspaceId: 'w',
          method: 'plugin/control',
          params: {
            action: 'resolve-proposal',
            decision: {
              sessionId: 's',
              requestId: '98a0dc46-f012-4c6a-a331-b1348465aa21',
              sha256: 'a'.repeat(64),
              decision: 'approve',
            },
          },
        })
      ).status
    ).toBe(400);
    expect(applied).toEqual([]);
    expect((await send('/plugin/control', expected)).status).toBe(200);
    expect(applied).toEqual([expected]);
  });
  it('routes validated automation commands to their machine owner and rejects foreign or malformed requests', async () => {
    const accepted: unknown[] = [];
    const handler = new LocalControlHandler({
      machineId: 'machine-1',
      logger,
      dispatchSession: vi.fn(),
      dispatchProject: vi.fn(),
      dispatchAutomation: async (command) => {
        accepted.push(command);
        return { ok: true, result: { rules: [] } };
      },
    });
    const command = {
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      command: { type: 'list' },
    };
    const send = (body: unknown) =>
      handler.handle({
        path: AUTOMATION_CONTROL_PATH,
        rawBody: JSON.stringify(body),
        requestId: 1,
      });
    expect(await send({ ...command, machineId: 'other' })).toMatchObject({ status: 403 });
    expect(await send({ ...command, command: { type: 'upsert', rule: {} } })).toMatchObject({
      status: 400,
    });
    expect(accepted).toEqual([]);
    expect(await send(command)).toMatchObject({
      status: 200,
      payload: { ok: true, result: { rules: [] } },
    });
    expect(accepted).toEqual([command]);
  });
  it.each([
    {
      machineId: 'machine-1',
      fail: false,
      expected: {
        status: 200,
        payload: {
          ok: true,
          responses: [
            { type: 'machine/dsh-providers_response', providers: [{ id: 'dsh-1', name: 'DSH' }] },
          ],
        },
      },
    },
    {
      machineId: 'machine-1',
      fail: true,
      expected: { status: 500, payload: { ok: false, error: 'catalog unavailable' } },
    },
    {
      machineId: 'other',
      fail: true,
      expected: { status: 403, payload: { ok: false, error: 'machine_mismatch' } },
    },
  ])(
    'owns DSH discovery failure at the IPC boundary: $machineId / fail=$fail',
    async ({ machineId, fail, expected }) => {
      const handler = new LocalControlHandler({
        machineId: 'machine-1',
        logger,
        dispatchSession: async () => {
          if (fail) throw new Error('catalog unavailable');
          return [
            { type: 'machine/dsh-providers_response', providers: [{ id: 'dsh-1', name: 'DSH' }] },
          ];
        },
        dispatchProject: async () => {
          throw new Error('unexpected project request');
        },
      });
      expect(
        await handler.handle({
          path: LOCAL_SESSION_CONTROL_PATH,
          rawBody: JSON.stringify({ type: 'machine/dsh-providers', machineId }),
          requestId: 1,
        })
      ).toEqual(expected);
    }
  );

  it('handles session-control messages without HTTP objects', async () => {
    const dispatchResponse: LocalSessionControlResponse = {
      type: 'session/create_response',
      sessionId: 'session-1',
      success: true,
    };
    const dispatchSession = vi.fn(async () => [dispatchResponse]);
    const handler = new LocalControlHandler({
      machineId: 'machine-1',
      logger,
      dispatchSession,
      dispatchProject: vi.fn(),
    });

    await expect(
      handler.handle({
        path: LOCAL_SESSION_CONTROL_PATH,
        rawBody: JSON.stringify(createSessionRequest()),
        requestId: 1,
      })
    ).resolves.toEqual({
      status: 200,
      payload: {
        ok: true,
        responses: [
          {
            type: 'session/create_ack',
            sessionId: 'session-1',
          },
          dispatchResponse,
        ],
      },
    });
    expect(dispatchSession).toHaveBeenCalledOnce();
  });

  it('handles project-control parse failures without HTTP objects', async () => {
    const dispatchProject = vi.fn<() => Promise<LocalProjectControlResponse>>();
    const handler = new LocalControlHandler({
      machineId: 'machine-1',
      logger,
      dispatchSession: vi.fn(),
      dispatchProject,
    });

    const response = await handler.handle({
      path: LOCAL_PROJECT_CONTROL_PATH,
      rawBody: '{"type":"local-project/list","machineId":1}',
      requestId: 2,
    });

    expect(response.status).toBe(400);
    expect(response.payload).toMatchObject({
      ok: false,
      type: 'local-project/list',
      error: 'invalid_request',
    });
    expect(dispatchProject).not.toHaveBeenCalled();
  });
});

describe.each(['machine RPC', 'local daemon'] as const)(
  'create-directory through %s (focused mock)',
  (route) => {
    let parentPath: string;
    let dispatch: (request: LocalProjectControlRequest) => Promise<LocalProjectControlResponse>;
    beforeEach(async () => {
      parentPath = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'lody-create-route-'))
      );
      // Exercise the real dispatchers and filesystem without starting daemon/session lifecycles.
      const target = Object.assign(
        Object.create(route === 'machine RPC' ? MessageHandler.prototype : LodyFleet.prototype),
        {
          machineId: 'machine-1',
          workspaceId: 'workspace-1',
          localProjectControlService: new LocalProjectControlService(logger),
          startInFlight: new Map(),
          cleanupOwners: new Map(),
          startupCleanupOwners: new Map(),
          runtimes: new Map([['workspace-1', {}]]),
        }
      ) as {
        dispatchLocalProjectControlViaRpc: typeof dispatch;
        dispatchLocalProjectControl: typeof dispatch;
      };
      dispatch =
        route === 'machine RPC'
          ? target.dispatchLocalProjectControlViaRpc.bind(target)
          : target.dispatchLocalProjectControl.bind(target);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await fs.rm(parentPath, { recursive: true, force: true });
    });
    const request = (parent: string): LocalProjectControlRequest => ({
      type: 'local-project/create-directory',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      parentPath: parent,
      name: 'new',
    });

    it('creates via the wire schema and returns the canonical directory without registration', async () => {
      const handler = new LocalControlHandler({
        machineId: 'machine-1',
        logger,
        dispatchSession: vi.fn(),
        dispatchProject: dispatch,
      });
      const result = await handler.handle({
        path: LOCAL_PROJECT_CONTROL_PATH,
        requestId: 1,
        rawBody: JSON.stringify(request(parentPath)),
      });
      expect(result).toEqual({
        status: 200,
        payload: {
          ok: true,
          type: 'local-project/create-directory',
          result: { path: path.join(parentPath, 'new') },
        },
      });
      expect(await fs.readdir(parentPath)).toEqual(['new']);
      expect(await fs.readdir(path.join(parentPath, 'new'))).toEqual([]);
      // No catalog dependency exists in this harness: an accidental registration fails the test.
      await expect(dispatch(request(parentPath))).resolves.toMatchObject({
        ok: false,
        error: 'already_exists',
      });
    });

    it.each([
      { machineId: 'other', error: 'machine_mismatch' },
      { workspaceId: 'other', error: 'workspace_not_found' },
      { name: '../escape', error: 'invalid_request' },
      { parentPath: 'relative', error: 'path_invalid' },
    ])('rejects $error before creating anything', async ({ error, ...patch }) => {
      await expect(
        dispatch({ ...request(parentPath), ...patch } as LocalProjectControlRequest)
      ).resolves.toMatchObject({ ok: false, error });
      expect(await fs.readdir(parentPath)).toEqual([]);
    });

    it('preserves the permission error returned by the machine filesystem', async () => {
      vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(
        Object.assign(new Error('denied'), { code: 'EACCES' })
      );
      await expect(dispatch(request(parentPath))).resolves.toMatchObject({
        ok: false,
        error: 'access_denied',
      });
      expect(await fs.readdir(parentPath)).toEqual([]);
    });
  }
);

describe('local E2EE pairing authority', () => {
  const request: LocalE2eePairingRequest = {
    version: 2,
    type: 'activate',
    approverDeviceId: '34'.repeat(32),
    approverSigningPublicKey: '04' + '34'.repeat(96),
    checkpointPosition: 0,
    checkpointHash: '12'.repeat(32),
    pairingSessionId: '78'.repeat(16),
    accountId: 'account',
    machineId: 'machine',
    workspaceId: 'workspace',
    genesisHash: '12'.repeat(32),
    machineDeviceId: '56'.repeat(32),
  };
  const workspace = { id: 'workspace', contentMode: 'e2ee', genesisHash: request.genesisHash };
  /** The activated owner Fleet hands to its runtime start; only its close is observable here. */
  const promotedOwner = (onClose: () => void = () => {}) =>
    ({ close: async () => onClose() }) as unknown as Awaited<
      ReturnType<typeof encryptedWorkspace.activateAndPromoteCliE2eeWorkspaceLegacy>
    >;
  const target = (overrides: Record<string, unknown> = {}) =>
    Object.assign(Object.create(LodyFleet.prototype), {
      stopped: false,
      machineId: 'machine',
      localPlatform: false,
      userId: 'account',
      cloudPort: { e2ee: {} },
      desiredWorkspaces: new Map([['workspace', workspace]]),
      runtimes: new Map([['workspace', { lody: { refreshEncryptedWorkspace: async () => true } }]]),
      startInFlight: new Map(),
      cleanupOwners: new Map(),
      startupCleanupOwners: new Map(),
      e2eeActivationInFlight: new Map(),
      e2eeResets: new Map(),
      modeConflictWorkspaceIds: new Set(),
      quarantinedWorkspaceIds: new Set(),
      failedStartWorkspaceIds: new Set(),
      startRetryDelayMs: new Map(),
      startWorkspace: async () => {},
      resolveWorkspaceRuntime: async () => ({
        lody: { refreshEncryptedWorkspace: async () => true },
      }),
      ...overrides,
    }) as {
      dispatchLocalE2eePairing: (input: LocalE2eePairingRequest) => Promise<unknown>;
      resetLocalE2eeIdentity: (input: LocalE2eeResetRequest) => Promise<{ archive: string | null }>;
    };
  it('drains only the selected workspace before whole-directory reset, fences pairing, and replays without stopping a replacement', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-identity-reset-'));
    vi.stubEnv('LODY_DATA_DIR', directory);
    const root = path.join(
      getLodyDataDir(),
      'e2ee',
      createHash('sha256').update('account').digest('hex'),
      'workspace'
    );
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const old = { lody: {} },
      sibling = { lody: {} };
    const runtimes = new Map([
      ['workspace', old],
      ['sibling', sibling],
    ]);
    const waitingForPairing = new Set<string>();
    let stopped = 0;
    const instance = target({
      runtimes,
      waitingForPairing,
      retryTimers: new Map(),
      refreshRuntimeState: () => {},
      stopWorkspace: async (id: string) => {
        entered.resolve();
        await release.promise;
        runtimes.delete(id);
        stopped++;
      },
    });
    const reset = {
      accountId: 'account',
      machineId: 'machine',
      workspaceId: 'workspace',
      resetId: randomUUID(),
    };
    try {
      await fs.mkdir(path.join(root, 'custody'), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(root, 'custody', 'protection'), 'file', { mode: 0o600 });
      await fs.writeFile(path.join(root, 'original'), 'retained evidence', { mode: 0o600 });
      const resetting = instance.resetLocalE2eeIdentity(reset);
      await entered.promise;
      await expect(instance.dispatchLocalE2eePairing(request)).rejects.toThrow(
        'e2ee_identity_busy'
      );
      expect(await fs.readFile(path.join(root, 'original'), 'utf8')).toBe('retained evidence');
      expect(runtimes.get('sibling')).toBe(sibling);
      release.resolve();
      const result = await resetting;
      if (!result.archive) throw new Error('expected archive');
      expect(await fs.readFile(path.join(result.archive, 'original'), 'utf8')).toBe(
        'retained evidence'
      );
      expect(waitingForPairing.has('workspace')).toBe(true);
      expect(runtimes.get('sibling')).toBe(sibling);
      const replacement = { lody: {} };
      runtimes.set('workspace', replacement);
      waitingForPairing.delete('workspace');
      expect(await instance.resetLocalE2eeIdentity(reset)).toEqual(
        expect.objectContaining({ archive: result.archive })
      );
      expect(runtimes.get('workspace')).toBe(replacement);
      expect(waitingForPairing.has('workspace')).toBe(false);
      expect(stopped).toBe(1);
    } finally {
      release.resolve();
      vi.unstubAllEnvs();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('validates the separate reset route and does not dispatch another machine', async () => {
    let accepted = false;
    const handler = new LocalControlHandler({
      machineId: 'machine',
      logger,
      dispatchSession: async () => [],
      dispatchProject: async () => ({ ok: false, error: 'unused' }),
      dispatchE2eeReset: async (message) => {
        accepted = true;
        return { ok: true, resetId: message.resetId, archive: null };
      },
    });
    const reset = {
      accountId: 'account',
      machineId: 'other-machine',
      workspaceId: 'workspace',
      resetId: randomUUID(),
    };
    const denied = await handler.handle({
      path: LOCAL_E2EE_RESET_PATH,
      rawBody: JSON.stringify(reset),
      requestId: 1,
    });
    expect(denied.status).toBe(403);
    expect(accepted).toBe(false);
    const result = await handler.handle({
      path: LOCAL_E2EE_RESET_PATH,
      rawBody: JSON.stringify({ ...reset, machineId: 'machine' }),
      requestId: 2,
    });
    expect(result).toEqual({
      status: 200,
      payload: { ok: true, resetId: reset.resetId, archive: null },
    });
    expect(accepted).toBe(true);
  });

  it('rejects partial-upgrade activation before dispatch and accepts only the complete v2 pinned context', async () => {
    let accepted = false;
    const handler = new LocalControlHandler({
      machineId: 'machine',
      logger,
      dispatchSession: async () => [],
      dispatchProject: async () => ({ ok: false, error: 'unused' }),
      dispatchE2eePairing: async () => {
        accepted = true;
        return { ok: true, type: 'activate' };
      },
    });
    for (const missing of ['approverDeviceId', 'checkpointHash', 'pairingSessionId']) {
      const partial = { ...request } as Record<string, unknown>;
      delete partial[missing];
      const result = await handler.handle({
        path: LOCAL_E2EE_PAIRING_PATH,
        rawBody: JSON.stringify(partial),
        requestId: 1,
      });
      expect(result).toEqual({ status: 400, payload: { ok: false, error: 'e2ee_invalid_input' } });
      expect(accepted).toBe(false);
    }
    expect(
      await handler.handle({
        path: LOCAL_E2EE_PAIRING_PATH,
        rawBody: JSON.stringify(request),
        requestId: 2,
      })
    ).toEqual({ status: 200, payload: { ok: true, type: 'activate' } });
    expect(accepted).toBe(true);
    // v2 carries no ledger handoff (formats-v1 §16.2), nor a v1 handshake.
    for (const retired of [
      { ledgerRecordsHex: ['aa'], ledgerPosition: 'p1:workspace:1:offset:0' },
      { version: 1 },
      { genesisRecordHex: 'aa' },
    ]) {
      accepted = false;
      expect(
        await handler.handle({
          path: LOCAL_E2EE_PAIRING_PATH,
          rawBody: JSON.stringify({ ...request, ...retired }),
          requestId: 3,
        })
      ).toEqual({ status: 400, payload: { ok: false, error: 'e2ee_invalid_input' } });
      expect(accepted).toBe(false);
    }
  });
  // The desktop must learn why pairing was refused; raw causes still never cross IPC.
  it('reports a fixed pairing refusal by its exact code and keeps raw failures generic', async () => {
    let failure: Error = new Error('e2ee_binding_conflict');
    const handler = new LocalControlHandler({
      machineId: 'machine',
      logger,
      dispatchSession: async () => [],
      dispatchProject: async () => ({ ok: false, error: 'unused' }),
      dispatchE2eePairing: async () => {
        throw failure;
      },
    });
    const send = () =>
      handler.handle({
        path: LOCAL_E2EE_PAIRING_PATH,
        rawBody: JSON.stringify(request),
        requestId: 1,
      });
    expect(await send()).toEqual({
      status: 503,
      payload: { ok: false, error: 'e2ee_binding_conflict' },
    });
    failure = new Error('/home/someone/.lody/e2ee/secret.key: EACCES token=abc');
    expect(await send()).toEqual({
      status: 503,
      payload: { ok: false, error: 'e2ee_pairing_unavailable' },
    });
  });
  it('refuses another account, ordinary workspace, foreign genesis and OSS mode before starting anything', async () => {
    for (const instance of [
      target({ userId: 'other' }),
      target({ localPlatform: true }),
      target({
        desiredWorkspaces: new Map([['workspace', { ...workspace, contentMode: 'plaintext' }]]),
      }),
      target({
        desiredWorkspaces: new Map([['workspace', { ...workspace, genesisHash: '34'.repeat(32) }]]),
      }),
    ]) {
      await expect(instance.dispatchLocalE2eePairing(request)).rejects.toThrow(
        /e2ee_(account_unavailable|binding_conflict)/
      );
    }
  });
  it('releases a running old device before installing and starting its replacement', async () => {
    const events: string[] = [];
    const preflight = vi
      .spyOn(encryptedWorkspace, 'validateCliE2eePairingIntentLegacy')
      .mockResolvedValue();
    const activation = vi
      .spyOn(encryptedWorkspace, 'activateAndPromoteCliE2eeWorkspaceLegacy')
      .mockImplementation(async (options) => {
        if (options.expectedDeviceId !== request.machineDeviceId) throw new Error('wrong target');
        events.push('installed replacement');
        return promotedOwner();
      });
    const instance = target({
      logger: { debug: () => {} },
      waitingForPairing: new Set(['workspace']),
      runtimes: new Map([
        ['workspace', { lody: { confirmEncryptedWorkspacePairing: async () => false } }],
      ]),
      stopWorkspace: async () => {
        events.push('released old owner');
      },
      startWorkspace: async () => {
        events.push('started replacement');
      },
    });
    try {
      expect(await instance.dispatchLocalE2eePairing(request)).toEqual({
        ok: true,
        type: 'activate',
      });
      expect(events).toEqual([
        'released old owner',
        'installed replacement',
        'started replacement',
      ]);
    } finally {
      activation.mockRestore();
      preflight.mockRestore();
    }
  });
  it('answers a verified local activation without waiting for the workspace runtime to start', async () => {
    // Same-machine pairing has no relay machine-pairing session to complete, and the
    // desktop's pairing deadline must not include Loro room joins or agent startup.
    const preflight = vi
      .spyOn(encryptedWorkspace, 'validateCliE2eePairingIntentLegacy')
      .mockResolvedValue();
    const owner = promotedOwner();
    const activation = vi
      .spyOn(encryptedWorkspace, 'activateAndPromoteCliE2eeWorkspaceLegacy')
      .mockResolvedValue(owner);
    let handed: unknown;
    const waitingForPairing = new Set(['workspace']);
    const instance = target({
      logger: { debug: () => {} },
      waitingForPairing,
      runtimes: new Map(),
      // A start that never settles: the pairing answer must not depend on it.
      startWorkspace: (_workspace: unknown, options?: { encryptedWorkspace?: unknown }) => {
        handed = options?.encryptedWorkspace;
        return new Promise<void>(() => {});
      },
      resolveWorkspaceRuntime: () => new Promise(() => {}),
    });
    try {
      expect(await instance.dispatchLocalE2eePairing(request)).toEqual({
        ok: true,
        type: 'activate',
      });
      // The start owns the activated owner instead of reopening its custody and SQLite.
      expect(handed).toBe(owner);
      expect(waitingForPairing.has('workspace')).toBe(false);
    } finally {
      activation.mockRestore();
      preflight.mockRestore();
    }
  });
  it('retries retained cleanup before replacing a device after a transient release failure', async () => {
    const events: string[] = [];
    const preflight = vi
      .spyOn(encryptedWorkspace, 'validateCliE2eePairingIntentLegacy')
      .mockResolvedValue();
    const cleanupOwners = new Map();
    const runtimes = new Map([
      ['workspace', { lody: { confirmEncryptedWorkspacePairing: async () => false } }],
    ]);
    const activation = vi
      .spyOn(encryptedWorkspace, 'activateAndPromoteCliE2eeWorkspaceLegacy')
      .mockImplementation(async () => {
        events.push('installed replacement');
        return promotedOwner();
      });
    const instance = target({
      logger: { debug: () => {} },
      waitingForPairing: new Set(),
      cleanupOwners,
      runtimes,
      stopWorkspace: async () => {
        cleanupOwners.set('workspace', {});
        throw new Error('release pending');
      },
      retryWorkspaceCleanup: async () => {
        events.push('released retained owner');
        cleanupOwners.clear();
        runtimes.clear();
      },
      startWorkspace: async () => {
        events.push('started replacement');
      },
    });
    try {
      await expect(instance.dispatchLocalE2eePairing(request)).rejects.toThrow('release pending');
      expect(events).toEqual([]);
      expect(await instance.dispatchLocalE2eePairing(request)).toEqual({
        ok: true,
        type: 'activate',
      });
      expect(events).toEqual([
        'released retained owner',
        'installed replacement',
        'started replacement',
      ]);
    } finally {
      activation.mockRestore();
      preflight.mockRestore();
    }
  });
  it('keeps a temporary mailbox failure retryable and acknowledges only a later verified refresh', async () => {
    let ready = false;
    const preflight = vi
      .spyOn(encryptedWorkspace, 'validateCliE2eePairingIntentLegacy')
      .mockResolvedValue();
    const instance = target({
      runtimes: new Map([
        [
          'workspace',
          {
            lody: {
              confirmEncryptedWorkspacePairing: async () => {
                if (!ready) throw new Error('e2ee_waiting_for_key');
                return true;
              },
            },
          },
        ],
      ]),
    });
    await expect(instance.dispatchLocalE2eePairing(request)).rejects.toThrow(
      'e2ee_waiting_for_key'
    );
    ready = true;
    expect(await instance.dispatchLocalE2eePairing(request)).toEqual({
      ok: true,
      type: 'activate',
    });
    preflight.mockRestore();
  });
  it('joins only the exact activation intent, with or without a ledger handoff, and recovers after a different intent is rejected', async () => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const preflight = vi
      .spyOn(encryptedWorkspace, 'validateCliE2eePairingIntentLegacy')
      .mockResolvedValue();
    const activation = vi
      .spyOn(encryptedWorkspace, 'activateAndPromoteCliE2eeWorkspaceLegacy')
      .mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return promotedOwner();
      });
    const runtimes = new Map();
    const instance = target({
      logger: { debug: () => {} },
      runtimes,
      waitingForPairing: new Set(['workspace']),
    });
    try {
      const first = instance.dispatchLocalE2eePairing(request);
      await entered.promise;
      const duplicate = instance.dispatchLocalE2eePairing({ ...request });
      await expect(
        instance.dispatchLocalE2eePairing({
          ...request,
          pairingSessionId: '89'.repeat(16),
          approverDeviceId: '67'.repeat(32),
        })
      ).rejects.toThrow('e2ee_binding_conflict');
      release.resolve();
      await expect(first).resolves.toEqual({ ok: true, type: 'activate' });
      await expect(duplicate).resolves.toEqual({ ok: true, type: 'activate' });
      expect(activation).toHaveBeenCalledTimes(1);
      await expect(instance.dispatchLocalE2eePairing({ ...request })).resolves.toEqual({
        ok: true,
        type: 'activate',
      });
    } finally {
      release.resolve();
      activation.mockRestore();
      preflight.mockRestore();
    }
  });
  it('invalid or failed same-device activation leaves its healthy existing owner available', async () => {
    const healthy: { lody: { confirmEncryptedWorkspacePairing: () => Promise<boolean> } } = {
      lody: {
        confirmEncryptedWorkspacePairing: async () => {
          throw new Error('synthetic getHistory unavailable');
        },
      },
    };
    const runtimes = new Map([['workspace', healthy]]),
      events: string[] = [];
    const preflight = vi
      .spyOn(encryptedWorkspace, 'validateCliE2eePairingIntentLegacy')
      .mockRejectedValueOnce(new Error('e2ee_binding_conflict'))
      .mockResolvedValue();
    const instance = target({
      logger: { debug: () => {} },
      runtimes,
      waitingForPairing: new Set(),
      stopWorkspace: async () => {
        runtimes.delete('workspace');
        events.push('stopped');
      },
      startWorkspace: async () => {
        events.push('started');
      },
    });
    try {
      await expect(instance.dispatchLocalE2eePairing(request)).rejects.toThrow(
        'e2ee_binding_conflict'
      );
      expect(runtimes.get('workspace')).toBe(healthy);
      await expect(instance.dispatchLocalE2eePairing(request)).rejects.toThrow(
        'synthetic getHistory unavailable'
      );
      expect(runtimes.get('workspace')).toBe(healthy);
      expect(events).toEqual([]);
      healthy.lody.confirmEncryptedWorkspacePairing = async () => true;
      await expect(instance.dispatchLocalE2eePairing(request)).resolves.toEqual({
        ok: true,
        type: 'activate',
      });
      expect(runtimes.get('workspace')).toBe(healthy);
    } finally {
      preflight.mockRestore();
    }
  });
});

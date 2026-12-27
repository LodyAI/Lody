import fs from 'node:fs';
import { Effect } from 'effect';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import * as managedRuntime from '../src/agent/managed-agent-runtime';
import * as processFacade from '@lody/shared/node/process';
import {
  callEncryptedReadFeature,
  decryptCodeCollabV2RpcPayload,
  encryptCodeCollabV2RpcPayload,
} from '@lody/loro-streams-rpc';
import { encryptedRpcFixture } from '../../../packages/loro-streams-rpc/tests/fixtures/e2ee-native-fixture';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSessionRoomId,
  machineFlockKeys,
  getMachineFlockLocalProjects,
  readMachineFlockRowsFromFlock,
  writeMachineFlockRowToFlock,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { Flock } from '@loro-dev/flock-wasm';
import { LocalControlHandler } from '../src/lib/local-control-handler';
import { LOCAL_MACHINE_RPC_PATH } from '@lody/shared/local-machine-rpc';
import { gitCommitAll, initGitRepoWithCommit } from './code-collab-v2-service-helpers';
import type { CodeCollabV2Service } from '../src/lib/code-collab/code-collab-v2-service';
import { MessageHandler } from '../src/lib/message-handler';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { ISession, SessionManager } from '../src/session/session-manager';
import { Session, getDefaultSessionWorkdir } from '../src/session/session';
import type { Logger } from '../src/utils/logger';
import {
  CodeCollabV3ContextOkSchema,
  CodeCollabV3QueryResponseSchema,
  CodeCollabV3ReadResponseSchema,
} from '@lody/shared/code-collab-v3';
import { createCloudStreamsTokenPort } from '../src/lib/cloud-cli-port';
import { createTestCloudPort } from './test-cloud-port';
import { heldFilesDir } from '../src/session/worktree/worktree-local-files';
import {
  deriveRepoIdFromGitHubRepo,
  getWorktreeHostPathFromDotlodyPath,
} from '@lody/shared/node/worktree-paths';

const sessionId = 'preview-chat' as SessionId;
const parentId = 'preview-parent' as SessionId;
const workspaceId = 'synthetic-workspace' as WorkspaceId;
const machineId = 'fixture-machine';
const content = 'A synthetic artifact survives runtime eviction.\n';
const logger: Logger = {
  info() {},
  warn() {},
  error() {},
  success() {},
  debug() {},
  trace() {},
  setLevel() {},
  child: () => logger,
  close: async () => {},
};

describe('MessageHandler file preview workspace lifecycle', () => {
  let dataDir: string;
  let handler: MessageHandler;
  let resident: ISession | null;
  let records: Map<string, { meta: Partial<SessionMeta>; deleted?: boolean }>;
  let restoreCodeCollab: () => void;
  let manager: SessionManager;
  let document: LoroDocumentManager;
  let localProjects: Flock;

  beforeEach(() => {
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lody-chat-preview-')));
    vi.stubEnv('LODY_DATA_DIR', dataDir);
    resident = null;
    localProjects = new Flock();
    records = new Map([
      [getSessionRoomId(sessionId), { meta: { machineId, userId: 'user-1' } }],
      [getSessionRoomId(parentId), { meta: { machineId, userId: 'user-1' } }],
    ]);
    const unexpected = () => {
      throw new Error('Preview must not start an agent or mutate documents');
    };
    manager = {
      getSession: () => resident,
      getPendingSession: () => undefined,
      resolveLocalProjectRootPath: async (id: string) =>
        getMachineFlockLocalProjects(
          readMachineFlockRowsFromFlock(localProjects, { families: ['localProject'] })
        )[id as never]?.rootPath ?? null,
      createSession: unexpected,
      on() {},
      setRequestPermissionHandler() {},
      cleanUp: async () => {},
    } as unknown as SessionManager;
    document = {
      isTransportConnected: () => true,
      peekLocalProjectRootPath: (_machine: string, id: string) =>
        getMachineFlockLocalProjects(
          readMachineFlockRowsFromFlock(localProjects, { families: ['localProject'] })
        )[id as never]?.rootPath ?? null,
      markMachineFlockDocDirty: unexpected,
      repo: {
        getDocMeta: async (id: string) => records.get(id),
        watch: () => ({ unsubscribe() {} }),
        openFlockDoc: unexpected,
        openDetachedFlockDoc: unexpected,
      },
      getOrCreateSessionDoc: unexpected,
      sendMachineHeartbeat: unexpected,
    } as unknown as LoroDocumentManager;
    handler = new MessageHandler(manager, document, logger, {
      token: 'synthetic-token',
      workspaceId,
      userId: 'user-1',
      machineId,
      machineName: 'synthetic-machine',
      cliVersion: '0.0.0',
      cloudPort: createTestCloudPort(),
    });
    // A successful preview must remain possible with all Code Collab access
    // forbidden, including watcher activation and Flock publication.
    const internals = handler as unknown as { codeCollabV2Service: object };
    const service = internals.codeCollabV2Service;
    internals.codeCollabV2Service = new Proxy({}, { get: unexpected });
    restoreCodeCollab = () => {
      internals.codeCollabV2Service = service;
    };
  });

  afterEach(async () => {
    restoreCodeCollab();
    await handler.cleanup();
    vi.unstubAllEnvs();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function encryptedHandler() {
    restoreCodeCollab();
    await handler.cleanup();
    handler = new MessageHandler(manager, document, logger, {
      token: 'synthetic-token',
      workspaceId,
      userId: 'user-1',
      machineId,
      machineName: 'synthetic-machine',
      cliVersion: '0.0.0',
      encryptedWorkspace: true,
      cloudPort: createTestCloudPort({
        billing: {
          getWorkspaceEntitlement: async () => ({
            effectivePlanTier: 'pro',
            checkoutPending: false,
          }),
        } as never,
      }),
    });
    restoreCodeCollab = () => {};
  }

  function diskSnapshot(root = dataDir): unknown {
    return fs
      .readdirSync(root)
      .sort()
      .map((name) => {
        const file = path.join(root, name);
        const stat = fs.lstatSync(file);
        return [
          name,
          stat.mode,
          stat.isSymbolicLink()
            ? fs.readlinkSync(file)
            : stat.isDirectory()
              ? diskSnapshot(file)
              : fs.readFileSync(file).toString('hex'),
        ];
      });
  }

  // The encrypted handler has already received the verified signer/read grant.
  // Test native admission as an actual Guest too, and bypass it at the server
  // boundary so an older/malicious client cannot restore the removed methods.
  it.each([
    ['machine/pi-extensions', {}],
    ['machine/memory', { action: 'list', providerId: 'nowledge-mem' }],
    ['project/probe-local-member', { localProjectId: 'synthetic', requestedByUserId: 'user-1' }],
    ['local-project/git-state', { localProjectId: 'synthetic', requestedByUserId: 'user-1' }],
    ['local-project/list-branches', { localProjectId: 'synthetic', requestedByUserId: 'user-1' }],
    ['session/history-read', { sessionId, query: { kind: 'count' } }],
    ['session/history-subscribe', { sessionId, subscription: { action: 'open', id: 'synthetic' } }],
    ['code-collab/open-current-diff', { sessionId, path: 'artifact.txt' }],
    ['code-collab/open-all-changes-diff', { sessionId }],
    ['code-collab/open-turn-diff', { sessionId, path: 'artifact.txt', turnId: 'synthetic' }],
  ])('denies Guest encrypted read query %s before machine work', async (method, params) => {
    await encryptedHandler();
    const f = encryptedRpcFixture({ guest: true });
    const processRun = vi
      .spyOn(processFacade, 'runCommandTextLegacy')
      .mockImplementation(async () => {
        throw new Error('Removed query reached the process boundary');
      });
    try {
      expect(
        [...f.ledger.view().inspectState().members.values()].some((m) => m.role === 'guest')
      ).toBe(true);
      const before = diskSnapshot();
      const admitted = await Effect.runPromise(
        f.sender.prepareFeature({
          requestId: 'aa'.repeat(16),
          request: { workspaceId, machineId, method, params },
        } as never)
      ).then(
        () => true,
        () => false
      );
      expect({ admitted, disk: diskSnapshot() }).toEqual({
        admitted: false,
        disk: before,
      });
    } finally {
      processRun.mockRestore();
      f.close();
    }
  });

  it('refuses a local file handoff in an encrypted workspace and copies nothing in plaintext', async () => {
    const source = path.join(dataDir, 'notes.txt');
    fs.writeFileSync(source, 'plaintext notes');
    const send = async () => {
      const replies: { success: boolean; error?: string; files?: unknown[] }[] = [];
      await (
        handler as unknown as {
          handleSessionFileSendLocal(
            message: {
              type: 'session/file-send-local';
              machineId: string;
              sessionId: string;
              paths: string[];
            },
            context: { send(reply: unknown): void }
          ): Promise<void>;
        }
      ).handleSessionFileSendLocal(
        { type: 'session/file-send-local', machineId, sessionId, paths: [source] },
        { send: (reply) => replies.push(reply as (typeof replies)[number]) }
      );
      return replies[0]!;
    };
    const blobs = path.join(dataDir, 'session-files');
    await encryptedHandler();
    expect(await send()).toMatchObject({ success: false, error: 'encrypted_transfer_required' });
    expect(fs.existsSync(blobs)).toBe(false);
  });

  it('refuses Guest Pi discovery without installing its real synthetic archive or launching its scanner', async () => {
    await encryptedHandler();
    const source = path.join(dataDir, 'archive-source');
    fs.mkdirSync(path.join(source, 'package'), { recursive: true });
    fs.writeFileSync(path.join(source, 'package', 'scan.js'), 'synthetic scanner');
    const archive = path.join(dataDir, 'synthetic-pi.tgz');
    await tar.c({ file: archive, cwd: source, gzip: true }, ['package']);
    const bytes = fs.readFileSync(archive);
    const downloads: string[] = [];
    const processEvents: string[] = [];
    const runtime = new managedRuntime.ManagedAgentRuntimeManager({
      rootDir: path.join(dataDir, 'agent-binaries'),
      platform: 'darwin',
      arch: 'arm64',
      nodeVersion: '24.22.1',
      runtimeBaseUrl: 'https://runtime.example.test',
      fetchImpl: async (url) => {
        downloads.push(String(url));
        return new Response(bytes);
      },
    });
    const definition = runtime.getDefinition('pi');
    const original = definition.platforms.node;
    definition.platforms.node = {
      fileName: 'synthetic-pi.tgz',
      compression: 'gzip',
      cmd: 'package/scan.js',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const managerRead = vi
      .spyOn(managedRuntime, 'getManagedAgentRuntimeManager')
      .mockReturnValue(runtime);
    // Deterministic process boundary: retain start/exit events, never run real
    // children. The real installer still verifies, extracts and writes its cache.
    const run = vi
      .spyOn(processFacade, 'runCommandTextLegacy')
      .mockImplementation(async (command) => {
        processEvents.push(JSON.stringify({ command: command.command, args: command.args }));
        return {
          stdout: JSON.stringify({ version: 1, agentDir: source, extensions: [], warnings: [] }),
          stderr: '',
          code: 0,
          signal: null,
        };
      });
    try {
      const before = diskSnapshot();
      const installed = await runtime.getRuntimeStatus('pi');
      const outcome = await readFeature('machine/pi-extensions', {}).then(
        () => 'allowed',
        () => 'denied'
      );
      expect({
        outcome,
        disk: diskSnapshot(),
        runtime: await runtime.getRuntimeStatus('pi'),
        downloads,
        processEvents,
      }).toEqual({
        outcome: 'denied',
        disk: before,
        runtime: installed,
        downloads: [],
        processEvents: [],
      });
    } finally {
      run.mockRestore();
      managerRead.mockRestore();
      definition.platforms.node = original;
    }
  });

  it('reports a failed managed download without disclosing the private mirror or requiring update opt-in', async () => {
    await encryptedHandler();
    const runtime = new managedRuntime.ManagedAgentRuntimeManager({
      rootDir: path.join(dataDir, 'agent-binaries'),
      platform: 'linux',
      arch: 'x64',
      runtimeBaseUrl: 'https://private-mirror.example.test',
      fetchImpl: async () => new Response(null, { status: 404 }),
    });
    const managerRead = vi
      .spyOn(managedRuntime, 'getManagedAgentRuntimeManager')
      .mockReturnValue(runtime);
    try {
      const query = async () => {
        const outcome = await readFeature('machine/acp-binary-status', {
          agentType: 'antigravity',
        });
        if (!outcome.ok) throw new Error('Status query was rejected');
        return outcome.result;
      };
      expect(await query()).not.toHaveProperty('error');
      await expect(runtime.ensureCurrentRuntime('antigravity')).rejects.toThrow('HTTP 404');
      const failed = await query();
      expect(failed).toMatchObject({
        success: true,
        status: 'not-installed',
        error: expect.stringContaining('HTTP 404'),
      });
      expect(failed).not.toHaveProperty('runtimeUpdate');
      expect(JSON.stringify(failed)).not.toContain('private-mirror');
    } finally {
      managerRead.mockRestore();
    }
  });

  it('keeps Guest encrypted file reads from recreating an evicted active chat directory', async () => {
    await encryptedHandler();
    resident = new Session({ sessionId } as never, logger);
    const before = diskSnapshot();
    const result = await readFeature('file/preview', { v: 3, sessionId, path: 'artifact.txt' });
    expect(diskSnapshot()).toEqual(before);
    expect(result).toMatchObject({ ok: false, code: 'workspace_root_unavailable' });
  });

  it.each([
    ['machine/status', {}, { success: true }],
    ['machine/ping', { requestId: 'synthetic' }, { success: true, message: 'pong' }],
    ['machine/acp-binary-status', { agentType: 'pi' }, { success: true, status: 'not-installed' }],
    [
      'machine/acp-binary-status',
      { agentType: 'pi', includeRuntimeUpdate: true },
      {
        success: true,
        status: 'not-installed',
        runtimeUpdate: { targetVersion: expect.any(String), phase: 'available' },
      },
    ],
    ['session/live-status', { sessionId }, { success: true }],
    [
      'file/preview',
      { v: 3, sessionId, path: 'artifact.txt' },
      { status: 'ok', content: { text: content } },
    ],
    [
      'file/list-dir',
      { v: 3, sessionId, path: '' },
      { status: 'ok', path: '', entries: [{ name: 'artifact.txt', type: 'file' }] },
    ],
    [
      'file/download-chunk',
      { sessionId, path: 'artifact.txt', offset: 0 },
      { status: 'ok', data: Buffer.from(content).toString('base64') },
    ],
    [
      'code-collab/open-text',
      { sessionId, path: 'artifact.txt' },
      { status: 'ok', text: { text: content } },
    ],
    [
      'code-collab/refresh-text',
      { sessionId, path: 'artifact.txt', digest: `sha256:${'0'.repeat(64)}` },
      { status: 'updated', text: { text: content } },
    ],
    [
      'code-collab/lsp-definition',
      { sessionId, path: 'artifact.txt' },
      { status: 'unsupported', code: 'lsp_not_wired' },
    ],
    [
      'code-collab/lsp-references',
      { sessionId, path: 'artifact.txt' },
      { status: 'unsupported', code: 'lsp_not_wired' },
    ],
  ])(
    'serves Guest encrypted read query %s without changing machine files or processes',
    async (method, payload, expected) => {
      await encryptedHandler();
      writeArtifact();
      const f = encryptedRpcFixture({ guest: true });
      const processEvents: string[] = [];
      const runtime = new managedRuntime.ManagedAgentRuntimeManager({
        rootDir: path.join(dataDir, 'missing-agent-binaries'),
        platform: 'darwin',
        arch: 'arm64',
        nodeVersion: '24.22.1',
        fetchImpl: async () => {
          throw new Error('Query tried to download');
        },
      });
      const managerRead = vi
        .spyOn(managedRuntime, 'getManagedAgentRuntimeManager')
        .mockReturnValue(runtime);
      const processRun = vi
        .spyOn(processFacade, 'runCommandTextLegacy')
        .mockImplementation(async (command) => {
          processEvents.push(command.command);
          throw new Error('Query tried to start a process');
        });
      try {
        const before = diskSnapshot();
        const wrapped = method.startsWith('file/') || method.startsWith('code-collab/');
        const input = {
          requestId: 'bb'.repeat(16),
          request: {
            workspaceId,
            machineId,
            method,
            ...(wrapped ? { ownerSessionId: sessionId } : {}),
            params: payload,
          },
        } as import('@lody/shared/e2ee-rpc').E2eeFeatureInput;
        const prepared = await Effect.runPromise(f.sender.prepareFeature(input));
        const opened = await Effect.runPromise(
          f.receiver.openFeature(f.machineId, prepared.frameHex)
        );
        if (!opened) throw new Error('missing request');
        const outcome = await handler.readEncryptedMachineRequest(opened.input.request, {
          requestId: opened.requestId,
          expiresAt: Number.MAX_SAFE_INTEGER,
          signal: new AbortController().signal,
        });
        const frames = await Effect.runPromise(
          f.receiver.sealFeatureResult(f.machineId, opened, outcome)
        );
        let accepted;
        for (const frame of frames)
          accepted = await Effect.runPromise(
            f.sender.acceptFeatureResponse(input, Buffer.from(frame).toString('hex'))
          );
        expect(accepted?.ok).toBe(true);
        expect(accepted?.ok ? accepted.result : undefined).toMatchObject(expected);
        expect({ disk: diskSnapshot(), processEvents }).toEqual({
          disk: before,
          processEvents: [],
        });
      } finally {
        processRun.mockRestore();
        managerRead.mockRestore();
        f.close();
      }
    }
  );

  it.each(['absent', 'stale'] as const)(
    'never repairs a %s project member link for a Guest file read',
    async (link) => {
      await encryptedHandler();
      const { root } = writeArtifact();
      const member = path.join(dataDir, 'member');
      fs.mkdirSync(member);
      const wrong = path.join(dataDir, 'wrong-member');
      fs.mkdirSync(wrong);
      if (link === 'stale') fs.symlinkSync(wrong, path.join(root, 'linked'));
      resident = new Session({ sessionId } as never, logger, root);
      records.set(getSessionRoomId(sessionId), {
        meta: {
          machineId,
          projectRun: {
            members: {
              linked: {
                access: 'link',
                src: { kind: 'local', machineId, localProjectId: 'local-member' },
                placement: { kind: 'root', dir: 'linked' },
              },
            },
          } as never,
        },
      });
      writeMachineFlockRowToFlock(
        localProjects,
        {
          key: machineFlockKeys.localProject('local-member' as never),
          value: {
            id: 'local-member',
            name: 'Synthetic member',
            rootPath: member,
            createdAtMs: 1,
          },
        },
        1
      );
      const before = diskSnapshot();
      const response = await readFeature('file/preview', {
        v: 3,
        sessionId,
        path: 'artifact.txt',
      });
      expect(response).toMatchObject({ ok: true });
      expect(diskSnapshot()).toEqual(before);
    }
  );

  it.each(['loaded', 'unloaded'] as const)(
    'uses only a %s machine project snapshot for encrypted file paths',
    async (state) => {
      await encryptedHandler();
      const root = path.join(dataDir, 'local-root');
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, 'artifact.txt'), content);
      records.set(getSessionRoomId(sessionId), {
        meta: { machineId, project: { kind: 'local', localProjectId: 'local-member' as never } },
      });
      if (state === 'loaded')
        writeMachineFlockRowToFlock(
          localProjects,
          {
            key: machineFlockKeys.localProject('local-member' as never),
            value: {
              id: 'local-member',
              name: 'Synthetic member',
              rootPath: root,
              createdAtMs: 1,
            },
          },
          1
        );
      const before = diskSnapshot();
      const response = await readFeature('file/preview', {
        v: 3,
        sessionId,
        path: 'artifact.txt',
      });
      if (state === 'loaded')
        expect(response).toMatchObject({
          ok: true,
          result: { status: 'ok', content: { text: content } },
        });
      else expect(response).toMatchObject({ ok: false, code: 'workspace_root_unavailable' });
      expect(diskSnapshot()).toEqual(before);
    }
  );

  it('refuses Guest Markdown worktree discovery before starting Git', async () => {
    await encryptedHandler();
    const { root } = writeArtifact();
    fs.mkdirSync(path.join(root, '.git'));
    const processEvents: string[] = [];
    const processRun = vi
      .spyOn(processFacade, 'runCommandTextLegacy')
      .mockImplementation(async (command) => {
        processEvents.push(command.command);
        throw new Error('Query tried to start Git');
      });
    try {
      const before = diskSnapshot();
      const response = await readFeature('file/preview', {
        v: 3,
        sessionId,
        path: 'artifact.txt',
        resolveMarkdownLink: true,
      });
      expect(response).toMatchObject({
        ok: true,
        result: { status: 'error', code: 'unsupported_protocol' },
      });
      expect({ disk: diskSnapshot(), processEvents }).toEqual({ disk: before, processEvents: [] });
    } finally {
      processRun.mockRestore();
    }
  });

  it.each(['file/preview', 'code-collab/open-text'] as const)(
    'adapts both %s callers to the same plain feature DTO',
    async (method) => {
      await encryptedHandler();
      writeArtifact();
      const params = {
        ...(method === 'file/preview' ? { v: 3 } : {}),
        sessionId,
        path: 'artifact.txt',
      };
      const direct = {
        workspaceId,
        machineId,
        ownerSessionId: sessionId,
        method,
        params,
      } as import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest;
      const context = {
        requestId: 'shared-read',
        expiresAt: Number.MAX_SAFE_INTEGER,
        signal: new AbortController().signal,
      };
      const baseline = diskSnapshot();
      const response = await handler.readEncryptedMachineRequest(direct, context);
      expect(response.ok).toBe(true);
      const result = await callEncryptedReadFeature({
        workspaceId,
        machineId,
        method,
        params: await encryptCodeCollabV2RpcPayload(sessionId, params),
        timeoutMs: 30_000,
        request: async (sharedRequest) => {
          expect({ ...sharedRequest, timeoutMs: undefined }).toEqual({
            ...direct,
            timeoutMs: undefined,
          });
          return handler.readEncryptedMachineRequest(sharedRequest, context);
        },
        supportsRemoteControl: async () => true,
      });
      expect(result).toHaveProperty('result');
      expect(await decryptCodeCollabV2RpcPayload(result.result as never, sessionId)).toEqual(
        response.ok ? response.result : undefined
      );
      expect(diskSnapshot()).toEqual(baseline);
    }
  );

  it('rejects cross-machine, cross-workspace and session-scoped project probes before filesystem access', async () => {
    for (const scope of [
      { machineId: 'other' },
      { workspaceId: 'other' },
      { ownerSessionId: sessionId },
    ]) {
      expect(
        await handler.handleLocalMachineRpc({
          machineId,
          workspaceId,
          ...scope,
          method: 'project/probe-local-member',
          params: { localProjectId: 'unregistered' },
        })
      ).toEqual({ ok: false, error: 'Project group probe scope mismatch' });
    }
  });

  it('serves encrypted project branch and Git state reads for verified roots and refuses tampered paths', async () => {
    await encryptedHandler();
    const { localProjectsLegacy } = await import('@lody/shared/node/local-project');
    const plainDir = path.join(dataDir, 'plain-dir');
    fs.mkdirSync(plainDir);
    const validId = localProjectsLegacy.createLocalProjectId(plainDir);
    writeMachineFlockRowToFlock(
      localProjects,
      {
        key: machineFlockKeys.localProject(validId),
        value: { id: validId, name: 'Plain', rootPath: plainDir, createdAtMs: 1 },
      },
      1
    );
    writeMachineFlockRowToFlock(
      localProjects,
      {
        key: machineFlockKeys.localProject('local-project-tampered' as never),
        value: {
          id: 'local-project-tampered',
          name: 'Tampered',
          rootPath: plainDir,
          createdAtMs: 1,
        },
      },
      1
    );
    const f = encryptedRpcFixture();
    try {
      const context = {
        requestId: 'cc'.repeat(16),
        expiresAt: Number.MAX_SAFE_INTEGER,
        signal: new AbortController().signal,
      };
      const okResult = await callEncryptedReadFeature({
        workspaceId,
        machineId,
        method: 'local-project/list-branches',
        params: { localProjectId: validId, requestedByUserId: 'user-1', limit: 10 },
        timeoutMs: 30_000,
        request: async (request) => {
          const prepared = await Effect.runPromise(
            f.sender.prepareFeature({ requestId: 'cc'.repeat(16), request })
          );
          const opened = await Effect.runPromise(
            f.receiver.openFeature(f.machineId, prepared.frameHex)
          );
          if (!opened) throw new Error('missing request');
          return handler.readEncryptedMachineRequest(opened.input.request, context);
        },
        supportsRemoteControl: async () => true,
      });
      expect(okResult).toMatchObject({
        result: {
          type: 'local-project/list-branches_response',
          success: true,
          result: { git: false },
        },
      });

      const tamperedResponse = await handler.readEncryptedMachineRequest(
        {
          workspaceId,
          machineId,
          method: 'local-project/list-branches',
          params: { localProjectId: 'local-project-tampered', requestedByUserId: 'user-1' },
        },
        context
      );
      expect(tamperedResponse).toMatchObject({
        ok: true,
        result: {
          type: 'local-project/list-branches_response',
          success: false,
          error: 'local_project_not_found',
        },
      });
      for (const [localProjectId, expected] of [
        [validId, { success: true, state: { git: false } }],
        ['local-project-tampered', { success: false, error: 'local_project_not_found' }],
      ] as const)
        expect(
          await handler.readEncryptedMachineRequest(
            {
              workspaceId,
              machineId,
              method: 'local-project/git-state',
              params: { localProjectId, requestedByUserId: 'user-1' },
            },
            context
          )
        ).toMatchObject({
          ok: true,
          result: { type: 'local-project/git-state_response', ...expected },
        });
      for (const [localProjectId, expected] of [
        [validId, { ok: true, type: 'local-project/list-files' }],
        ['local-project-tampered', { ok: false, error: 'local_project_not_found' }],
      ] as const)
        expect(
          await handler.readEncryptedMachineRequest(
            {
              workspaceId,
              machineId,
              method: 'local-project/control',
              params: {
                request: {
                  type: 'local-project/list-files',
                  machineId,
                  workspaceId,
                  localProjectId,
                  requestedByUserId: 'user-1',
                },
              },
            } as never,
            context
          )
        ).toMatchObject({ ok: true, result: expected });
      const gitState = {
        workspaceId,
        machineId,
        method: 'local-project/git-state' as const,
        params: { localProjectId: validId, requestedByUserId: 'user-1' },
      };
      expect(
        await handler.handleEncryptedSessionWork(gitState, {
          accountId: 'user-1',
          executionUserId: 'user-1',
        })
      ).toMatchObject({ ok: true, result: { success: true } });
      expect(
        await handler.handleEncryptedSessionWork(gitState, {
          accountId: 'user-1',
          executionUserId: 'e2ee-member:00',
        })
      ).toMatchObject({ ok: true, result: { success: false, error: 'access_denied' } });
      await expect(
        handler.handleEncryptedSessionWork(gitState, {
          accountId: 'member-account',
          executionUserId: 'e2ee-member:00',
        })
      ).rejects.toThrow('e2ee_feature_requester');
    } finally {
      f.close();
    }
  });

  it('checks the Sorbet config before dispatching local credential requests', async () => {
    const internals = handler as unknown as {
      sorbetCredentials: {
        catalog: () => Promise<{ credentials: []; authenticationMethods: [] }>;
        list: (id: string) => Promise<Array<{ providerId: string; type: string }>>;
        logout: (id: string, providerId: string) => Promise<void>;
      };
    };
    const removed: string[] = [];
    internals.sorbetCredentials = {
      catalog: async () => ({ credentials: [], authenticationMethods: [] }),
      list: async () => [{ providerId: 'openai', type: 'oauth' }],
      logout: async (_id, providerId) => {
        removed.push(providerId);
      },
    };
    const config = { id: 'config', machineId, cliType: 'builtin', agentType: 'sorbet' };
    document.getAgentConfigForMachineLaunch = async () => config as never;
    const providerId = '提供商 / 账户';
    const control = new LocalControlHandler({
      machineId,
      logger,
      dispatchSession: async () => {
        throw new Error('unexpected');
      },
      dispatchProject: async () => {
        throw new Error('unexpected');
      },
      dispatchMachineRpc: (message) => handler.handleLocalMachineRpc(message),
    });
    const send = (message: unknown) =>
      control.handle({
        path: LOCAL_MACHINE_RPC_PATH,
        rawBody: JSON.stringify(message),
        requestId: 1,
      });
    const base = { machineId, workspaceId };
    expect(await send({ ...base, method: 'sorbet/credentials-list', params: {} })).toMatchObject({
      status: 200,
      payload: {
        ok: true,
        result: { type: 'sorbet/credentials-list', credentials: [], authenticationMethods: [] },
      },
    });
    expect(
      await send({ ...base, method: 'sorbet/credentials-list', params: { configId: 'config' } })
    ).toMatchObject({
      status: 200,
      payload: {
        ok: true,
        result: {
          type: 'sorbet/credentials-list',
          credentials: [{ providerId: 'openai', type: 'oauth' }],
        },
      },
    });
    expect(
      await send({
        ...base,
        method: 'sorbet/credentials-logout',
        params: { configId: 'config', providerId },
      })
    ).toMatchObject({
      status: 200,
      payload: { ok: true, result: { type: 'sorbet/credentials-logout' } },
    });
    expect(removed).toEqual([providerId]);
    expect(
      await send({
        ...base,
        machineId: 'other',
        method: 'sorbet/credentials-logout',
        params: { configId: 'config', providerId },
      })
    ).toMatchObject({ status: 403 });
    config.agentType = 'other';
    expect(
      await send({
        ...base,
        method: 'sorbet/credentials-logout',
        params: { configId: 'config', providerId },
      })
    ).toMatchObject({ status: 200, payload: { ok: false } });
    expect(removed).toEqual([providerId]);
  });

  const readFeature = (method: string, params: Record<string, unknown>) =>
    handler.readEncryptedMachineRequest(
      {
        workspaceId,
        machineId,
        method,
        params,
        ...(method.startsWith('file/') || method.startsWith('code-collab/')
          ? { ownerSessionId: sessionId }
          : {}),
      } as never,
      {
        requestId: 'ab'.repeat(16),
        expiresAt: Number.MAX_SAFE_INTEGER,
        signal: new AbortController().signal,
      }
    );

  function writeArtifact(id = sessionId, text = content) {
    const root = getDefaultSessionWorkdir(id);
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'artifact.txt');
    fs.writeFileSync(file, text);
    return { root, file };
  }

  it('reads v3 over local IPC only with the ordinary Host enabled and rechecks the Session', async () => {
    restoreCodeCollab();
    await handler.cleanup();
    restoreCodeCollab = () => {};
    vi.stubEnv('LODY_CODE_COLLAB_V3_STREAMS_READ', '1');
    const streamsTokens = createCloudStreamsTokenPort({
      token: 'synthetic-token',
      logger,
      authBaseUrl: 'https://fixture.convex.cloud',
    });
    let advertised: unknown;
    handler = new MessageHandler(manager, document, logger, {
      token: 'synthetic-token',
      workspaceId,
      userId: 'user-1',
      machineId,
      machineName: 'fixture',
      cliVersion: '1.0.0',
      cloudPort: createTestCloudPort({
        streamsTokens,
        access: {
          authorizeCollabRead: async () => null,
          registerMachineAccess: async (row) => {
            advertised = row.codeCollabV3StreamsContext;
          },
        },
      }),
    });
    // Keep the fixture offline. Real request handling is covered by the in-memory streams pair.
    vi.spyOn(handler, 'startMachineRpcServer').mockImplementation(() => {});
    try {
      await handler.activateRemoteServices();
    } finally {
      await streamsTokens.closeLegacy();
    }
    writeArtifact();
    const control = new LocalControlHandler({
      machineId,
      logger,
      dispatchSession: vi.fn(),
      dispatchProject: vi.fn(),
      dispatchMachineRpc: (message) => handler.handleLocalMachineRpc(message),
    });
    async function send(method: string, fields: object) {
      const response = await control.handle({
        path: LOCAL_MACHINE_RPC_PATH,
        rawBody: JSON.stringify({
          machineId,
          workspaceId,
          method,
          params: { sessionId, ...fields },
        }),
        requestId: 1,
      });
      return response.payload;
    }
    const initial = diskSnapshot();
    const context = await send('code-collab/v3-context', {});
    expect(context).toMatchObject({
      ok: true,
      result: { status: 'ok', capabilities: { codeCollabV3LocalFiles: 1 } },
    });
    const local = CodeCollabV3ContextOkSchema.parse((context as { result: unknown }).result);
    expect(local.capabilities.codeCollabV3LocalSave).toBeUndefined();
    const { hostInstance, capabilityGeneration } = local;
    expect(advertised).toEqual({
      hostInstance,
      capabilityGeneration,
      capabilities: {
        codeCollabV3StreamsBrowse: 1,
        codeCollabV3StreamsFiles: 1,
        codeCollabV3StreamsDiffList: 1,
        codeCollabV3StreamsDiff: 1,
      },
    });
    const route = { hostInstance, capabilityGeneration, rootId: 'main' };
    const open = await send('code-collab/v3-query', {
      ...route,
      kind: 'file',
      path: 'artifact.txt',
    });
    expect(open).toMatchObject({
      ok: true,
      result: { status: 'ok', file: { rawBytes: Buffer.byteLength(content) } },
    });
    const opened = CodeCollabV3QueryResponseSchema.parse((open as { result: unknown }).result);
    if (opened.status !== 'ok' || !('file' in opened)) throw new Error('Missing local descriptor');
    const range = { ...route, handle: opened.file.handle, offset: 0, length: 1024 };
    const read = await send('code-collab/v3-read', range);
    const body = CodeCollabV3ReadResponseSchema.parse((read as { result: unknown }).result);
    if (body.status !== 'ok') throw new Error('Missing local block');
    expect(Buffer.from(body.blocks[0]!.data, 'base64').toString()).toBe(content);
    records.get(getSessionRoomId(sessionId))!.meta.isArchived = true;
    expect(await send('code-collab/v3-read', range)).toMatchObject({
      result: { code: 'permission_denied' },
    });
    expect(diskSnapshot()).toEqual(initial);
    await encryptedHandler();
    expect(await send('code-collab/v3-context', {})).toMatchObject({
      ok: false,
      code: 'method_unavailable',
    });
  });

  it('serves snapshots and saves, and persists turn totals without opening FI or FIS', async () => {
    restoreCodeCollab();
    const { root, file } = writeArtifact();
    await initGitRepoWithCommit(root);
    await gitCommitAll(root, 'baseline');
    const rooms: string[] = [];
    const recordRoom = async (id: string) => {
      rooms.push(id);
      throw new Error('Unexpected room: ' + id);
    };
    Object.assign(document.repo, {
      openFlockDoc: recordRoom,
      openDetachedFlockDoc: recordRoom,
      upsertDocMeta: async (id: string, patch: Partial<SessionMeta>) => {
        const row = records.get(id);
        if (row) Object.assign(row.meta, patch);
      },
    });
    const { codeCollabV2Service: service } = handler as unknown as {
      codeCollabV2Service: CodeCollabV2Service;
    };
    const snapshot = await service.getFileIndex({ sessionId });
    expect(snapshot.fileIndex['artifact.txt']).toBeTruthy();
    const opened = await service.openText({ sessionId, path: 'artifact.txt' });
    const text = 'updated\n';
    const saved = await service.saveText({
      sessionId,
      requestedByUserId: 'user-1',
      path: 'artifact.txt',
      baseDigest: opened.digest,
      text: { encoding: 'plain', text, rawBytes: Buffer.byteLength(text) },
    });
    expect(saved.status).toBe('ok');
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    await service.refreshSharedStateAfterTurn({ sessionId });
    expect(records.get(getSessionRoomId(sessionId))?.meta.diffStats?.allChange).toMatchObject({
      files: 1,
      add: 1,
      del: 1,
    });
    expect(service.getPublishedDiffGeneration(sessionId, 'artifact.txt')).toBeTruthy();
    expect(rooms.filter((id) => /:fis?:/.test(id))).toEqual([]);
  });

  function request(
    method: 'file/preview' | 'file/resolve-local',
    file = 'artifact.txt',
    ownerSessionId?: SessionId
  ) {
    return handler.handleLocalMachineRpc({
      method,
      machineId,
      workspaceId,
      ownerSessionId,
      params: { v: 3, sessionId, path: file },
    });
  }

  it.each(['relative', 'absolute'] as const)(
    'keeps %s previews readable after runtime eviction',
    async (kind) => {
      const { root, file } = writeArtifact();
      resident = {
        getHostWorkdir: () => root,
        getWorkdir: () => root,
        getParentSessionId: () => undefined,
      } as ISession;
      const requestedPath = kind === 'absolute' ? file : 'artifact.txt';
      const warm = await request('file/preview', requestedPath);
      expect(warm).toMatchObject({
        ok: true,
        result: { status: 'ok', content: { text: content } },
      });
      resident = null;
      expect(await request('file/preview', requestedPath)).toEqual(warm);
      expect(await request('file/resolve-local', requestedPath)).toMatchObject({
        ok: true,
        result: { status: 'local-file', absolutePath: file, external: false },
      });
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }
  );

  it('resolves a cold child to its parent directory and preserves the owner check', async () => {
    records.set(getSessionRoomId(sessionId), { meta: { machineId, parentSessionId: parentId } });
    writeArtifact(sessionId, 'Wrong child directory');
    const { file } = writeArtifact(parentId);
    expect(await request('file/preview', 'artifact.txt', parentId)).toMatchObject({
      ok: true,
      result: { status: 'ok', content: { text: content } },
    });
    expect(await request('file/resolve-local', 'artifact.txt', parentId)).toMatchObject({
      ok: true,
      result: { status: 'local-file', absolutePath: file },
    });
    expect(await request('file/preview', 'artifact.txt', sessionId)).toMatchObject({
      ok: true,
      result: { status: 'error', code: 'permission_denied' },
    });
  });

  it.each(['file/preview', 'file/resolve-local'] as const)(
    'does not create a missing chat directory for %s',
    async (method) => {
      expect(await request(method)).toMatchObject({
        ok: true,
        result: { status: 'error', code: 'workspace_root_unavailable' },
      });
      expect(fs.existsSync(path.join(dataDir, 'chats'))).toBe(false);
    }
  );

  it.each(['root', 'child'] as const)(
    'resolves an absolute local artifact without the %s workspace directory',
    async (kind) => {
      if (kind === 'child') {
        records.set(getSessionRoomId(sessionId), {
          meta: { machineId, parentSessionId: parentId },
        });
      }
      const file = path.join(dataDir, 'external.txt');
      fs.writeFileSync(file, content);
      expect(
        await request('file/resolve-local', file, kind === 'child' ? parentId : sessionId)
      ).toMatchObject({
        ok: true,
        result: { status: 'local-file', absolutePath: file, path: file, external: true },
      });
      expect(await request('file/preview', file)).toMatchObject({
        ok: true,
        result: { status: 'error', code: 'workspace_root_unavailable' },
      });
      expect(await request('file/resolve-local', 'external.txt')).toMatchObject({
        ok: true,
        result: { status: 'error', code: 'workspace_root_unavailable' },
      });
      expect(fs.existsSync(path.join(dataDir, 'chats'))).toBe(false);
    }
  );

  it('checks local owner identity before resolving an absolute artifact without a workspace', async () => {
    const file = path.join(dataDir, 'external.txt');
    fs.writeFileSync(file, content);
    records.set(getSessionRoomId(sessionId), { meta: { machineId, parentSessionId: parentId } });
    expect(await request('file/resolve-local', file, sessionId)).toMatchObject({
      ok: true,
      result: { status: 'error', code: 'permission_denied' },
    });
    for (const meta of [
      { machineId: 'another-machine' },
      { machineId, isArchived: true },
      { machineId, parentSessionId: 'nested-parent' as SessionId },
    ]) {
      records.set(getSessionRoomId(parentId), { meta });
      expect(await request('file/resolve-local', file, parentId)).toMatchObject({
        ok: true,
        result: { status: 'error', code: 'permission_denied' },
      });
    }
    records.delete(getSessionRoomId(parentId));
    expect(await request('file/resolve-local', file, parentId)).toMatchObject({
      ok: true,
      result: { status: 'error', code: 'session_not_found' },
    });
  });

  it('reports a missing file in an existing chat as file_not_found', async () => {
    writeArtifact();
    expect(await request('file/preview', 'missing.txt')).toMatchObject({
      ok: true,
      result: { status: 'error', code: 'file_not_found' },
    });
  });

  it.each(['session', 'parent'] as const)(
    'rejects invalid %s metadata even when its files exist',
    async (target) => {
      writeArtifact();
      writeArtifact(parentId);
      if (target === 'parent') {
        records.set(getSessionRoomId(sessionId), {
          meta: { machineId, parentSessionId: parentId },
        });
      }
      const id = getSessionRoomId(target === 'parent' ? parentId : sessionId);
      const cases = [
        { record: undefined, code: 'session_not_found' },
        { record: { meta: { machineId }, deleted: true }, code: 'session_not_found' },
        { record: { meta: { machineId, isArchived: true } }, code: 'permission_denied' },
        { record: { meta: { machineId: 'another-machine' } }, code: 'permission_denied' },
        { record: { meta: { machineId, isWorktree: true } }, code: 'workspace_root_unavailable' },
      ];
      for (const { record, code } of cases) {
        if (record) records.set(id, record);
        else records.delete(id);
        for (const method of ['file/preview', 'file/resolve-local'] as const) {
          expect(await request(method)).toMatchObject({
            ok: true,
            result: { status: 'error', code },
          });
        }
      }
    }
  );

  it('reports a reclaimed worktree without waiting for a session start', async () => {
    const repoFullName = 'synthetic/reclaimed';
    records.set(getSessionRoomId(sessionId), {
      meta: { machineId, userId: 'user-1', repoFullName },
    });
    const worktreePath = getWorktreeHostPathFromDotlodyPath(
      deriveRepoIdFromGitHubRepo(repoFullName),
      sessionId,
      dataDir
    );
    fs.mkdirSync(heldFilesDir(worktreePath), { recursive: true });
    (manager as unknown as { isWorktreeSessionBusy: () => boolean }).isWorktreeSessionBusy = () =>
      false;

    expect(await request('file/preview')).toMatchObject({
      ok: true,
      result: {
        status: 'error',
        code: 'workspace_root_unavailable',
        message: expect.stringContaining('workspace was reclaimed'),
      },
    });
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it('does not substitute a chat directory for an unresolved parent project or nested parent', async () => {
    writeArtifact();
    writeArtifact(parentId);
    records.set(getSessionRoomId(sessionId), { meta: { machineId, parentSessionId: parentId } });
    for (const extra of [
      { repoFullName: 'synthetic/project' },
      { parentSessionId: 'nested-parent' as SessionId },
    ]) {
      records.set(getSessionRoomId(parentId), { meta: { machineId, ...extra } });
      expect(await request('file/preview')).toMatchObject({
        ok: true,
        result: { status: 'error', code: 'workspace_root_unavailable' },
      });
    }
  });
});

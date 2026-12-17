import { describe, expect, it } from 'vitest';
import {
  LocalMachineRpcResponseSchema,
  LocalMachineRpcRequestSchema,
  safeParseLocalMachineRpcRequest,
} from '../src/local-machine-rpc';
import { isE2eeFeatureMethod, E2eeFeatureInputSchema, e2eeRpcPolicy } from '../src/e2ee-rpc';

describe('local Machine RPC', () => {
  it('bounds Sorbet credential identifiers and excludes unexpected fields', () => {
    const request = {
      machineId: 'm',
      workspaceId: 'w',
      method: 'sorbet/credentials-logout',
      params: { configId: 'config', providerId: 'openai' },
    };
    expect(LocalMachineRpcRequestSchema.safeParse(request).success).toBe(true);
    for (const providerId of ['', 'a'.repeat(1025)]) {
      expect(
        LocalMachineRpcRequestSchema.safeParse({
          ...request,
          params: { ...request.params, providerId },
        }).success
      ).toBe(false);
    }
    for (const providerId of ['提供商 / 帐号', '../provider', 'a'.repeat(1024)]) {
      expect(
        LocalMachineRpcRequestSchema.safeParse({
          ...request,
          params: { ...request.params, providerId },
        }).success
      ).toBe(true);
      expect(
        LocalMachineRpcResponseSchema.safeParse({
          ok: true,
          result: { type: 'sorbet/credentials-list', credentials: [{ providerId, type: 'oauth' }] },
        }).success
      ).toBe(true);
    }
    expect(
      LocalMachineRpcResponseSchema.safeParse({
        ok: true,
        result: {
          type: 'sorbet/credentials-list',
          credentials: [{ providerId: 'openai', type: 'oauth', token: 'secret' }],
        },
      }).success
    ).toBe(false);
  });
  it('accepts custom endpoints that discover models from the server', () => {
    const provider = {
      name: 'Gateway',
      protocol: 'openai-completions',
      baseUrl: 'https://example.test/v1',
      models: [],
    };
    const request = {
      machineId: 'm',
      workspaceId: 'w',
      method: 'sorbet/providers-create',
      params: { configId: 'config', provider },
    };
    expect(LocalMachineRpcRequestSchema.parse(request)).toEqual(request);
    const response = {
      ok: true,
      result: { type: 'sorbet/providers-create', provider: { ...provider, id: 'endpoint' } },
    };
    expect(LocalMachineRpcResponseSchema.parse(response)).toEqual(response);
  });

  it('edits a stored endpoint without letting the client rewrite its models', () => {
    const request = {
      machineId: 'm',
      workspaceId: 'w',
      method: 'sorbet/providers-update',
      params: {
        configId: 'config',
        providerId: 'endpoint',
        provider: { name: 'Gateway', protocol: 'openai-responses', baseUrl: 'https://e.test' },
      },
    };
    expect(LocalMachineRpcRequestSchema.parse(request)).toEqual(request);
    expect(
      LocalMachineRpcRequestSchema.safeParse({
        ...request,
        params: { ...request.params, provider: { ...request.params.provider, models: [] } },
      }).success
    ).toBe(false);
    expect(isE2eeFeatureMethod('sorbet/providers-update')).toBe(true);
  });

  it('retains selected roots across file RPC parsing and defaults legacy requests to main at dispatch', () => {
    for (const [method, params] of [
      ['code-collab/get-file-index', { sessionId: 's' }],
      ['code-collab/open-text', { sessionId: 's', path: 'a.txt' }],
      ['code-collab/lsp-definition', { sessionId: 's', path: 'a.txt' }],
      ['code-collab/lsp-references', { sessionId: 's', path: 'a.txt' }],
      ['file/preview', { v: 3, sessionId: 's', path: 'a.txt' }],
    ] as const) {
      const request = { machineId: 'm', workspaceId: 'w', method, params };
      expect(LocalMachineRpcRequestSchema.parse(request)).toEqual(request);
      const rooted = { ...request, params: { ...params, rootId: 'member:docs' } };
      expect(LocalMachineRpcRequestSchema.parse(rooted)).toEqual(rooted);
      expect(
        LocalMachineRpcRequestSchema.safeParse({
          ...request,
          params: { ...params, rootId: '../host' },
        }).success
      ).toBe(false);
    }
  });

  it('accepts a registered local member reference and validates the path-free probe result', () => {
    const request = {
      machineId: 'm',
      workspaceId: 'w',
      method: 'project/probe-local-member',
      params: { localProjectId: 'local' },
    };
    expect(LocalMachineRpcRequestSchema.parse(request)).toEqual(request);
    expect(
      LocalMachineRpcRequestSchema.safeParse({
        ...request,
        params: { ...request.params, rootPath: '/host' },
      }).success
    ).toBe(false);
    const response = {
      ok: true,
      result: {
        type: 'project/probe-local-member',
        repoFullName: 'acme/api',
        isGit: true,
        submodules: [{ path: 'proto', url: '../proto.git', repoFullName: 'acme/proto' }],
      },
    };
    expect(LocalMachineRpcResponseSchema.parse(response)).toEqual(response);
    expect(
      LocalMachineRpcResponseSchema.safeParse({
        ok: true,
        result: { ...response.result, rootPath: '/host' },
      }).success
    ).toBe(false);
  });
  it('allows Pi discovery by saved config reference but never caller launch inputs', () => {
    const request = {
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      method: 'machine/pi-extensions',
      params: { configId: 'pi-config' },
    };
    expect(safeParseLocalMachineRpcRequest(JSON.stringify(request)).success).toBe(true);
    for (const fields of [
      { command: 'pi' },
      { env: { NODE_OPTIONS: '--require untrusted' } },
      { path: '/untrusted' },
    ]) {
      expect(
        safeParseLocalMachineRpcRequest(
          JSON.stringify({ ...request, params: { ...request.params, ...fields } })
        ).success
      ).toBe(false);
    }
    const response = {
      ok: true,
      result: {
        success: true,
        discovery: { version: 1, agentDir: '/fixture', extensions: [], warnings: [] },
      },
    };
    expect(LocalMachineRpcResponseSchema.parse(response)).toEqual(response);
  });
});

it('accepts typed memory operations and rejects caller-provided commands', () => {
  const request = {
    machineId: 'machine',
    workspaceId: 'workspace',
    method: 'machine/memory',
    params: {
      action: 'create',
      providerId: 'nowledge-mem',
      input: { id: 'reviewer', name: 'Reviewer' },
    },
  };
  expect(LocalMachineRpcRequestSchema.safeParse(request).success).toBe(true);
  expect(
    LocalMachineRpcRequestSchema.safeParse({
      ...request,
      params: { ...request.params, command: 'other' },
    }).success
  ).toBe(false);
});

it('accepts machine/memory-repo requests and marks them ownerOnly in E2EE policy', () => {
  const request = {
    machineId: 'machine',
    workspaceId: 'workspace',
    method: 'machine/memory-repo',
    params: {
      action: 'readFile',
      workspaceId: 'workspace',
      memoryId: 'release-bot',
      path: 'MEMORY.md',
    },
  };
  expect(LocalMachineRpcRequestSchema.safeParse(request).success).toBe(true);
  expect(
    LocalMachineRpcRequestSchema.safeParse({
      ...request,
      params: { ...request.params, extra: true },
    }).success
  ).toBe(false);
  expect(
    LocalMachineRpcResponseSchema.safeParse({
      ok: true,
      result: { type: 'machine/memory-repo', ok: false, errorCode: 'unavailable', error: 'none' },
    }).success
  ).toBe(true);
  expect(e2eeRpcPolicy('machine/memory-repo')).toEqual({
    lane: 'write',
    scope: 'machine',
    remoteControl: true,
    ownerOnly: true,
  });
});

it.each(['ios-simulator', 'android-emulator'] as const)(
  'admits signed %s controls while keeping agent-control local',
  (platform) => {
    const request = {
      workspaceId: 'workspace',
      machineId: 'machine',
      method: `${platform}/control`,
      params: { sessionId: 'session', requestedByUserId: 'owner', command: { action: 'list' } },
    };
    expect(E2eeFeatureInputSchema.parse({ requestId: '1'.repeat(32), request }).request).toEqual(
      request
    );
    expect(e2eeRpcPolicy(request.method)).toEqual({
      lane: 'write',
      scope: 'machine',
      remoteControl: true,
    });
    expect(
      E2eeFeatureInputSchema.safeParse({
        requestId: '2'.repeat(32),
        request: {
          ...request,
          method: `${platform}/agent-control`,
          params: { sessionId: 'session', command: { action: 'list' } },
        },
      }).success
    ).toBe(false);
  }
);

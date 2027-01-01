import { describe, expect, it } from 'vitest';
import {
  LocalMachineRpcResponseSchema,
  LocalMachineRpcRequestSchema,
  SorbetHostSettingsSchema,
  SorbetHostSettingsUpdateSchema,
  SorbetRemoteControlOperationSchema,
  SorbetRemoteControlResultSchema,
  normalizeSorbetLocale,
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

describe('Code Collab v3 RPC transport contracts', () => {
  const hostInstance = '0123456789abcdef0123456789abcdef';

  it('keeps context local and classifies signed E2EE reads and saves by scope', () => {
    const requests = [
      {
        machineId: 'machine-local',
        workspaceId: 'workspace-1',
        ownerSessionId: 'owner-1',
        method: 'code-collab/v3-context' as const,
        params: { sessionId: 'session-1' },
      },
      {
        machineId: 'machine-local',
        workspaceId: 'workspace-1',
        ownerSessionId: 'owner-1',
        method: 'code-collab/v3-query' as const,
        params: {
          sessionId: 'session-1',
          rootId: 'main',
          hostInstance,
          capabilityGeneration: 1,
          kind: 'dir' as const,
          path: 'src',
        },
      },
      {
        machineId: 'machine-local',
        workspaceId: 'workspace-1',
        ownerSessionId: 'owner-1',
        method: 'code-collab/v3-diff' as const,
        params: {
          sessionId: 'session-1',
          rootId: 'member:docs',
          hostInstance,
          capabilityGeneration: 1,
          source: { kind: 'current' as const, scope: 'branch' as const },
        },
      },
    ];

    const common = {
      sessionId: 'session-1',
      rootId: 'main',
      hostInstance,
      capabilityGeneration: 1,
    };
    for (const request of [
      { ...requests[1], params: { ...common, kind: 'file', path: 'src/index.ts' } },
      { ...requests[2], params: { ...common, source: { kind: 'current' }, path: 'src/index.ts' } },
      {
        ...requests[2],
        params: { ...common, source: { kind: 'current' }, focusPath: 'src/index.ts' },
      },
      {
        machineId: 'machine-local',
        workspaceId: 'workspace-1',
        ownerSessionId: 'owner-1',
        method: 'code-collab/v3-read' as const,
        params: { ...common, handle: 'fh_1', offset: 0, length: 64 },
      },
      {
        machineId: 'machine-local',
        workspaceId: 'workspace-1',
        ownerSessionId: 'owner-1',
        method: 'code-collab/v3-diff-read' as const,
        params: {
          ...common,
          comparisonId: 'cmp_1',
          reads: [{ handle: 'dh_1', offset: 0, length: 64 }],
        },
      },
    ]) {
      expect(LocalMachineRpcRequestSchema.safeParse(request).success).toBe(true);
      expect(E2eeFeatureInputSchema.safeParse({ requestId: 'b'.repeat(32), request }).success).toBe(
        true
      );
    }
    const saveRequest = {
      machineId: 'machine-local',
      workspaceId: 'workspace-1',
      ownerSessionId: 'owner-1',
      method: 'code-collab/v3-save' as const,
      params: { ...common, op: 'status' as const, saveId: 'c'.repeat(32) },
    };
    expect(LocalMachineRpcRequestSchema.safeParse(saveRequest).success).toBe(true);
    expect(isE2eeFeatureMethod('code-collab/v3-save')).toBe(true);
    expect(e2eeRpcPolicy('code-collab/v3-save')).toEqual({ lane: 'write', scope: 'machine' });
    expect(
      E2eeFeatureInputSchema.safeParse({ requestId: 'c'.repeat(32), request: saveRequest }).success
    ).toBe(true);
    expect(e2eeRpcPolicy('code-collab/v3-read')).toEqual({ lane: 'read', scope: 'machine' });
    expect(e2eeRpcPolicy('code-collab/v3-diff-read')).toEqual({
      lane: 'read',
      scope: 'session-read',
    });
    for (const request of requests) {
      expect(LocalMachineRpcRequestSchema.parse(request)).toEqual(request);
      if (request.method === 'code-collab/v3-context') {
        expect(isE2eeFeatureMethod(request.method)).toBe(false);
        expect(e2eeRpcPolicy(request.method)).toBeUndefined();
        expect(
          E2eeFeatureInputSchema.safeParse({
            requestId: 'a'.repeat(32),
            request,
          }).success
        ).toBe(false);
      } else {
        expect(isE2eeFeatureMethod(request.method)).toBe(true);
        expect(e2eeRpcPolicy(request.method)).toEqual(
          request.method === 'code-collab/v3-query'
            ? { lane: 'read', scope: 'machine' }
            : { lane: 'read', scope: 'session-read' }
        );
        expect(
          E2eeFeatureInputSchema.safeParse({
            requestId: 'a'.repeat(32),
            request,
          }).success
        ).toBe(true);
      }
    }

    expect(
      LocalMachineRpcResponseSchema.parse({
        ok: true,
        result: {
          status: 'ok',
          hostInstance,
          capabilityGeneration: 1,
          capabilities: { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 },
        },
      })
    ).toBeDefined();
  });

  it('normalizes Sorbet locales and validates hostSettings.locale + plugin control RPC contracts', () => {
    expect(normalizeSorbetLocale(undefined)).toBe('en');
    expect(normalizeSorbetLocale('')).toBe('en');
    expect(normalizeSorbetLocale('zh')).toBe('zh');
    expect(normalizeSorbetLocale('zh-CN')).toBe('zh');
    expect(normalizeSorbetLocale('zh_Hans_CN.UTF-8')).toBe('zh');
    expect(normalizeSorbetLocale('zh_Hant')).toBe('zh');
    expect(normalizeSorbetLocale('en-US')).toBe('en');
    expect(normalizeSorbetLocale('ja')).toBe('en');

    expect(SorbetHostSettingsSchema.parse({ locale: 'zh-CN' })).toEqual({ locale: 'zh-CN' });
    expect(SorbetHostSettingsSchema.safeParse({ locale: null }).success).toBe(false);
    expect(SorbetHostSettingsSchema.safeParse({ locale: '   ' }).success).toBe(false);
    expect(SorbetHostSettingsUpdateSchema.parse({ locale: null })).toEqual({ locale: null });
    expect(SorbetHostSettingsUpdateSchema.parse({ locale: 'zh' })).toEqual({ locale: 'zh' });

    const pluginOperations = [
      { method: 'sorbet/plugins-scan' as const, params: {} },
      {
        method: 'sorbet/plugins-scan' as const,
        params: { workspace: '/repo', skipPiPreflight: true },
      },
      { method: 'sorbet/plugins-config-get' as const, params: {} },
      {
        method: 'sorbet/plugins-config-update' as const,
        params: { patch: { discovery: { piUser: true, piWorkspace: false } } },
      },
      {
        method: 'sorbet/plugins-entry-configure' as const,
        params: {
          entryId: 'pi:user:my-ext',
          enabled: true,
          config: { timeoutMs: 5000, nested: ['a', true, null] },
        },
      },
    ];

    for (const op of pluginOperations) {
      expect(SorbetRemoteControlOperationSchema.parse(op)).toEqual(op);
      const request = { machineId: 'm1', workspaceId: 'w1', ...op };
      expect(LocalMachineRpcRequestSchema.parse(request)).toEqual(request);
      expect(isE2eeFeatureMethod(op.method)).toBe(true);
      expect(e2eeRpcPolicy(op.method)).toEqual({
        lane: 'write',
        scope: 'machine',
        ownerOnly: true,
      });
      expect(E2eeFeatureInputSchema.safeParse({ requestId: 'd'.repeat(32), request }).success).toBe(
        true
      );
    }

    const scanResult = {
      type: 'sorbet/plugins-scan' as const,
      scan: {
        dataDirectory: '/home/user/.lody/sorbet',
        config: { discovery: { piUser: true, piWorkspace: false } },
        sources: [
          {
            id: 'pi-user',
            kind: 'pi-user' as const,
            ecosystem: 'pi' as const,
            entryPrefix: 'pi:user:',
            path: '/home/user/.pi/agent/extensions',
            canonicalPath: '/home/user/.pi/agent/extensions',
            enabled: true,
            exists: true,
          },
        ],
        entries: [
          {
            entryId: 'pi:user:helper',
            sourceId: 'pi-user',
            ecosystem: 'pi' as const,
            format: 'pi-package' as const,
            name: 'helper',
            version: '1.2.0',
            description: 'Pi helper extension',
            path: '/home/user/.pi/agent/extensions/helper',
            entrypoints: ['index.ts'],
            skillDirectories: [],
            hasLocalNodeModules: false,
            configuredEnabled: true,
            effectiveEnabled: true,
            status: 'ready' as const,
            diagnostics: [
              {
                severity: 'warning' as const,
                code: 'dynamic_import',
                message: 'Uses dynamic import',
                sourceId: 'pi-user',
                entryId: 'pi:user:helper',
              },
            ],
          },
        ],
        diagnostics: [],
      },
    };
    expect(SorbetRemoteControlResultSchema.parse(scanResult)).toEqual(scanResult);
    expect(LocalMachineRpcResponseSchema.parse({ ok: true, result: scanResult })).toEqual({
      ok: true,
      result: scanResult,
    });
  });

  it('validates sorbet/provider-accounts-* local and remote RPC contracts and owner-only E2EE policy', () => {
    const createReq = {
      machineId: 'm',
      workspaceId: 'w',
      method: 'sorbet/provider-accounts-create',
      params: {
        configId: 'config',
        account: { baseProviderId: 'openai-codex', name: 'OpenAI Codex · Work' },
      },
    };
    expect(LocalMachineRpcRequestSchema.parse(createReq)).toEqual(createReq);
    expect(
      SorbetRemoteControlOperationSchema.parse({
        method: createReq.method,
        params: createReq.params,
      })
    ).toEqual({
      method: createReq.method,
      params: createReq.params,
    });

    const updateReq = {
      machineId: 'm',
      workspaceId: 'w',
      method: 'sorbet/provider-accounts-update',
      params: {
        configId: 'config',
        providerId: 'openai-codex--00000000-0000-4000-8000-000000000001',
        account: { name: 'OpenAI Codex · Team' },
      },
    };
    expect(LocalMachineRpcRequestSchema.parse(updateReq)).toEqual(updateReq);
    expect(
      LocalMachineRpcRequestSchema.safeParse({
        ...updateReq,
        params: {
          ...updateReq.params,
          account: { name: 'OpenAI Codex · Team', baseProviderId: 'anthropic' },
        },
      }).success
    ).toBe(false);

    const listResp = {
      ok: true,
      result: {
        type: 'sorbet/provider-accounts-list',
        accounts: [
          {
            id: 'openai-codex--00000000-0000-4000-8000-000000000001',
            baseProviderId: 'openai-codex',
            name: 'OpenAI Codex · Team',
          },
        ],
      },
    };
    expect(LocalMachineRpcResponseSchema.parse(listResp)).toEqual(listResp);

    for (const method of [
      'sorbet/provider-accounts-list',
      'sorbet/provider-accounts-create',
      'sorbet/provider-accounts-update',
      'sorbet/provider-accounts-delete',
    ] as const) {
      expect(isE2eeFeatureMethod(method)).toBe(true);
      expect(e2eeRpcPolicy(method)).toEqual({
        lane: 'write',
        scope: 'machine',
        ownerOnly: true,
      });
    }
  });
});

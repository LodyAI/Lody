import { describe, expect, it } from 'vitest';

import {
  BuiltinRuntimeOverridesSchema,
  MessageContentSchema,
  normalizeSessionTurnInputConfig,
  SessionHistoryInputConfigSchema,
  LocalSessionControlResponseSchema,
  MachineAcpAuthenticateRequestSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  safeParseLocalSessionControlRequest,
  safeParseServerToMachine,
  MachineAcpCapabilitiesRefreshRequestSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  ServerToClientSchema,
  SessionCreateRequestSchema,
} from '../src/message-schemas';

import { ACP_AUTHENTICATION_FORM_MAX_BYTES } from '../src/acp-authentication-limits';
import { parseSessionImageThumbnailOptions } from '../src/session-image';
import { LodyOperationItemSchema } from '../src/session-orchestration';

describe('bot_message contract additions', () => {
  it('accepts new inbox/replace fields and keeps legacy card rows valid', () => {
    expect(
      MessageContentSchema.safeParse({
        type: 'bot_message',
        id: 'm1',
        body: 'hello',
        inboxCardId: 'card-1',
        inboxItemIds: ['item-1'],
        replaces: ['m0'],
        edited: true,
      }).success
    ).toBe(true);
    expect(
      MessageContentSchema.safeParse({
        type: 'bot_message',
        id: 'm2',
        body: '',
        card: {
          kind: 'next_step',
          title: 'Next',
          actions: [{ label: 'Go', intent: { kind: 'bot_prompt', prompt: 'Go' } }],
        },
        actionResolutions: {},
      }).success
    ).toBe(true);
    expect(
      MessageContentSchema.safeParse({
        type: 'bot_message',
        id: 'm3',
        body: '',
        replaces: Array.from({ length: 9 }, (_, index) => `m${index}`),
      }).success
    ).toBe(false);
  });
});

describe('message-schemas machine ACP capabilities refresh', () => {
  it('accepts only a persisted config reference for capability probing', () => {
    const request = {
      type: 'machine/acp-capabilities-refresh',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      configId: 'config-1',
    };

    expect(MachineAcpCapabilitiesRefreshRequestSchema.safeParse(request).success).toBe(true);
    expect(
      MachineAcpCapabilitiesRefreshRequestSchema.safeParse({
        ...request,
        cliType: 'registry',
        agentType: 'env-agent',
        customAcp: { command: '/tmp/untrusted-acp' },
        env: { ACP_PROVIDER_TOKEN: 'attacker-controlled' },
        runtimeOverrides: { kimiPath: '/tmp/untrusted-kimi' },
      }).success
    ).toBe(false);
  });

  it('strips unknown future fields from refresh responses and capability entries', () => {
    const parsed = MachineAcpCapabilitiesRefreshResponseSchema.safeParse({
      type: 'machine/acp-capabilities-refresh_response',
      machineId: 'machine-1',
      configId: 'config-1',
      cliType: 'builtin',
      agentType: 'codex',
      success: true,
      futureResponseField: 'ignored',
      modes: [{ id: 'agent', name: 'Agent', futureModeField: true }],
      models: [{ modelId: 'gpt-5', name: 'GPT-5', futureModelField: 1 }],
      capability: {
        cliType: 'builtin',
        agentType: 'codex',
        modes: [{ id: 'agent', name: 'Agent', futureModeField: true }],
        models: [{ modelId: 'gpt-5', name: 'GPT-5', futureModelField: 1 }],
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'gpt-5',
            options: [{ value: 'gpt-5', name: 'GPT-5', futureOptionField: 'x' }],
            futureConfigOptionField: true,
          },
        ],
        availableCommands: [{ name: 'help', futureCommandField: true }],
        systemPrompt: true,
        futureCapabilityField: true,
        fetchedAt: 1_700_000_000_000,
      },
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).not.toHaveProperty('futureResponseField');
      expect(parsed.data.capability).toHaveProperty('systemPrompt', true);
      expect(parsed.data.capability).not.toHaveProperty('futureCapabilityField');
      expect(parsed.data.capability?.modes[0]).toEqual({ id: 'agent', name: 'Agent' });
      expect(parsed.data.capability?.models[0]).toEqual({ modelId: 'gpt-5', name: 'GPT-5' });
      expect(parsed.data.capability?.configOptions?.[0]?.options[0]).toEqual({
        value: 'gpt-5',
        name: 'GPT-5',
      });
      expect(parsed.data.capability?.availableCommands?.[0]).toEqual({ name: 'help' });
    }

    expect(
      MachineAcpCapabilitiesRefreshResponseSchema.safeParse({
        type: 'machine/acp-capabilities-refresh_response',
        machineId: 'machine-1',
        configId: 'config-1',
        cliType: 'builtin',
        agentType: 'codex',
        success: true,
        capability: {
          cliType: 'builtin',
          agentType: 'codex',
          modes: [],
          models: [],
          fetchedAt: 'not-a-number',
        },
      }).success
    ).toBe(false);
  });
});

describe('message-schemas machine ACP authentication', () => {
  it('carries more than 32 advertised authentication methods through RPC', () => {
    const authMethods = Array.from({ length: 46 }, (_, index) => ({
      type: 'agent',
      id: `provider-${index}`,
      name: `Provider ${index}`,
    }));
    const progress = {
      type: 'machine/acp-authentication-progress',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'sorbet',
      status: 'auth-methods',
      interactionId: 'choice-1',
      authMethods,
    };
    expect(MachineAcpAuthenticationProgressMessageSchema.safeParse(progress).success).toBe(true);
    expect(
      MachineAcpCapabilitiesRefreshResponseSchema.safeParse({
        type: 'machine/acp-capabilities-refresh_response',
        machineId: 'machine-1',
        configId: 'config-1',
        cliType: 'builtin',
        agentType: 'sorbet',
        success: false,
        authRequired: true,
        authMethods,
      }).success
    ).toBe(true);
  });

  it('accepts config-bound starts and request-bound follow-ups', () => {
    const request = {
      type: 'machine/acp-authenticate',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      requestId: 'auth-1',
      action: 'start',
      configId: 'config-1',
    };
    const forgedStart = {
      ...request,
      cliType: 'registry',
      agentType: 'custom-agent',
      customAcp: { command: '/tmp/untrusted-acp' },
      env: { TOKEN: 'attacker-controlled' },
      runtimeOverrides: { kimiPath: '/tmp/untrusted-kimi' },
    };
    const progress = {
      type: 'machine/acp-authentication-progress',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'kimi',
      status: 'authorization',
      authorizationUrl: 'https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH',
      userCode: 'ABCD-EFGH',
      expiresInSeconds: 1800,
    };
    const submitCode = {
      type: 'machine/acp-authenticate',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      requestId: 'auth-input-1',
      action: 'submit-code',
      authenticationRequestId: 'auth-1',
      authorizationCode: 'browser-code',
    };
    const response = {
      type: 'machine/acp-authenticate_response',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'kimi',
      success: true,
      disposition: 'authenticated',
      capabilitiesRefreshed: false,
      authRequired: true,
      authMethods: [{ type: 'terminal', args: ['--login'] }],
      error: 'Authentication required',
    };
    const methodProgress = {
      type: 'machine/acp-authentication-progress',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'custom-agent',
      status: 'auth-methods',
      interactionId: 'method-choice-1',
      authMethods: [{ type: 'agent', id: 'oauth', name: 'Browser' }],
    };
    const formProgress = {
      type: 'machine/acp-authentication-progress',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'custom-agent',
      status: 'input-required',
      interactionId: 'form-1',
      message: 'Complete sign-in',
      form: {
        fields: [
          { id: 'code', type: 'secret', label: 'Code', required: true },
          {
            id: 'account',
            type: 'select',
            label: 'Account',
            required: true,
            options: [{ value: 'work', label: 'Work' }],
          },
          {
            id: 'domain',
            type: 'text',
            label: 'Domain',
            placeholder: 'company.ghe.com',
            required: false,
          },
        ],
      },
    };
    const submitInput = {
      type: 'machine/acp-authenticate',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      requestId: 'auth-input-2',
      action: 'submit-input',
      authenticationRequestId: 'auth-1',
      interactionId: 'form-1',
      authenticationInput: JSON.stringify({
        action: 'accept',
        content: { code: 'one-time-code', account: 'work' },
      }),
    };
    const runtimeDownloadProgress = {
      type: 'machine/acp-authentication-progress',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'codex',
      status: 'runtime-download',
      runtimeName: 'codex',
      runtimePhase: 'downloading',
      runtimePercent: 42,
    };

    expect(MachineAcpAuthenticateRequestSchema.safeParse(request).success).toBe(true);
    // A method picked from the advertised list travels on the start request.
    expect(
      MachineAcpAuthenticateRequestSchema.safeParse({ ...request, methodId: 'oauth' }).success
    ).toBe(true);
    for (const methodId of ['', '   ', 'x'.repeat(1025)]) {
      expect(MachineAcpAuthenticateRequestSchema.safeParse({ ...request, methodId }).success).toBe(
        false
      );
    }
    expect(MachineAcpAuthenticateRequestSchema.safeParse(forgedStart).success).toBe(false);
    expect(MachineAcpAuthenticateRequestSchema.safeParse(submitCode).success).toBe(true);
    expect(MachineAcpAuthenticateRequestSchema.safeParse(submitInput).success).toBe(true);
    expect(
      MachineAcpAuthenticateRequestSchema.safeParse({
        type: 'machine/acp-authenticate',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        requestId: 'auth-cancel-1',
        action: 'cancel',
        authenticationRequestId: 'auth-1',
        customAcp: { command: '/tmp/untrusted-acp' },
      }).success
    ).toBe(false);
    expect(MachineAcpAuthenticationProgressMessageSchema.safeParse(progress).success).toBe(true);
    expect(MachineAcpAuthenticationProgressMessageSchema.safeParse(methodProgress).success).toBe(
      true
    );
    expect(MachineAcpAuthenticationProgressMessageSchema.safeParse(formProgress).success).toBe(
      true
    );
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse(runtimeDownloadProgress).success
    ).toBe(true);
    // runtime-download progress requires the runtime identity it reports on.
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...runtimeDownloadProgress,
        runtimeName: undefined,
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...runtimeDownloadProgress,
        runtimePhase: undefined,
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...runtimeDownloadProgress,
        runtimePercent: 101,
      }).success
    ).toBe(false);
    expect(MachineAcpAuthenticateResponseSchema.safeParse(response).success).toBe(true);
    expect(LocalSessionControlResponseSchema.safeParse(response).success).toBe(true);
    expect(safeParseLocalSessionControlRequest(JSON.stringify(request)).success).toBe(true);
    expect(safeParseLocalSessionControlRequest(JSON.stringify(submitCode)).success).toBe(true);
    expect(ServerToClientSchema.safeParse(progress).success).toBe(true);
  });

  it('rejects unsafe authorization schemes and incomplete interaction progress', () => {
    const base = {
      type: 'machine/acp-authentication-progress',
      machineId: 'machine-1',
      requestId: 'auth-1',
      agentType: 'custom-agent',
    };

    for (const authorizationUrl of ['javascript:alert(1)', 'file:///tmp/credential']) {
      expect(
        MachineAcpAuthenticationProgressMessageSchema.safeParse({
          ...base,
          status: 'authorization',
          authorizationUrl,
        }).success
      ).toBe(false);
    }
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'authorization',
        authorizationUrl: 'http://127.0.0.1:8787/callback',
      }).success
    ).toBe(true);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'authorization',
        authorizationUrl: 'https://provider.example.test/oauth',
        requiresAuthorizationConsent: true,
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'auth-methods',
        interactionId: 'methods-1',
        authMethods: [{ type: 'env_var', id: 'legacy-env', name: 'Legacy environment' }],
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'auth-methods',
        interactionId: 'methods-1',
        authMethods: [
          { type: 'agent', id: 'oauth', name: 'Browser' },
          { type: 'agent', id: 'oauth', name: 'Duplicate' },
        ],
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'auth-methods',
        interactionId: 'methods-1',
        authMethods: [{ type: 'agent', name: 'Missing id' }],
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'input-required',
        interactionId: 'form-1',
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'input-required',
        interactionId: 'form-1',
        form: {
          fields: [
            {
              id: 'token',
              type: 'secret',
              label: 'Token',
              required: true,
              defaultValue: 'must-not-be-retained',
            },
          ],
        },
      }).success
    ).toBe(false);
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        ...base,
        status: 'input-required',
        interactionId: 'form-1',
        form: {
          fields: [
            {
              id: 'account',
              type: 'select',
              label: 'Account',
              required: true,
              options: [{ value: 'work', label: 'Work' }],
              defaultValue: 'missing',
            },
          ],
        },
      }).success
    ).toBe(false);
  });

  it('rejects a form whose valid individual fields exceed the total byte budget', () => {
    const options = Array.from({ length: 20 }, (_, index) => ({
      value: `${String(index).padStart(2, '0')}-${'x'.repeat(16_380)}`,
      label: `Option ${index}`,
    }));
    const form = {
      fields: [
        {
          id: 'account',
          type: 'select',
          label: 'Account',
          required: true,
          options,
        },
      ],
    };
    expect(new TextEncoder().encode(JSON.stringify(form)).byteLength).toBeGreaterThan(
      ACP_AUTHENTICATION_FORM_MAX_BYTES
    );
    expect(
      MachineAcpAuthenticationProgressMessageSchema.safeParse({
        type: 'machine/acp-authentication-progress',
        machineId: 'machine-1',
        requestId: 'auth-1',
        agentType: 'custom-agent',
        status: 'input-required',
        interactionId: 'form-1',
        form,
      }).success
    ).toBe(false);
  });
});

describe('message-schemas acpSessionConfig', () => {
  it('accepts forward-compatible extra keys in acpSessionConfig', () => {
    const result = SessionCreateRequestSchema.safeParse({
      type: 'session/create',
      sessionId: 'session-1',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      project: {
        kind: 'github',
        repoFullName: 'owner/repo',
        branch: 'main',
      },
      acpSessionConfig: {
        prompt: 'hello',
        cliType: 'builtin',
        agentType: 'codex',
        issuePRMentions: [
          {
            type: 'issue',
            title: 'Fix crash',
            url: 'https://github.com/org/repo/issues/1',
            number: 1,
          },
        ],
        // Simulate a newer web field unknown to an older machine binary.
        futureField: { enabled: true },
      },
      userId: 'user-1',
      userName: 'User',
      userEmail: 'user@example.com',
    });

    expect(result.success).toBe(true);
  });

  it('drops Loro Mirror container ids from configOptionValues', () => {
    const result = SessionCreateRequestSchema.safeParse({
      type: 'session/create',
      sessionId: 'session-1',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      acpSessionConfig: {
        prompt: 'hello',
        cliType: 'builtin',
        agentType: 'codex',
        configOptionValues: {
          approval: 'never',
          $cid: 'cid:21@8796158212915367241:Map',
        },
      },
      userId: 'user-1',
      userName: 'User',
      userEmail: 'user@example.com',
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.acpSessionConfig.configOptionValues).toEqual({
        approval: 'never',
      });
    }
  });

  it('rejects session/create project without branch', () => {
    const result = SessionCreateRequestSchema.safeParse({
      type: 'session/create',
      sessionId: 'session-1',
      machineId: 'machine-1',
      workspaceId: 'workspace-1',
      project: {
        kind: 'github',
        repoFullName: 'owner/repo',
      },
      acpSessionConfig: {
        prompt: 'hello',
        cliType: 'builtin',
        agentType: 'codex',
      },
      userId: 'user-1',
      userName: 'User',
      userEmail: 'user@example.com',
    });

    expect(result.success).toBe(false);
  });
});

describe('normalizeSessionTurnInputConfig', () => {
  it('drops provider launch fields from turn input', () => {
    const injected = {
      prompt: 'hello',
      cliType: 'builtin',
      agentType: 'pi',
      modelId: 'pi',
      customAcp: { command: '/tmp/injected-acp' },
      runtimeOverrides: { piExtensions: ['/tmp/injected.ts'] },
    };

    expect(normalizeSessionTurnInputConfig(injected)).toEqual({
      prompt: 'hello',
      cliType: 'builtin',
      agentType: 'pi',
      modelId: 'pi',
    });

    const stored = SessionHistoryInputConfigSchema.safeParse(injected);
    expect(stored.success).toBe(true);
    expect(stored.data).toEqual({
      prompt: 'hello',
      cliType: 'builtin',
      agentType: 'pi',
      modelId: 'pi',
    });
  });
});

describe('safeParseServerToMachine legacy project compatibility', () => {
  it('accepts legacy nested `project` branch field and normalizes it', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/chat',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        project: {
          kind: 'github',
          repoFullName: 'owner/repo',
          project: 'main',
        },
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'builtin',
          agentType: 'codex',
        },
        userTurnId: 'turn-1',
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/chat');
      expect(result.data.project).toEqual({
        kind: 'github',
        repoFullName: 'owner/repo',
        branch: 'main',
      });
    }
  });

  it('accepts legacy top-level repoFullName/branch fields and normalizes to project', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/create',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        repoFullName: 'owner/repo',
        branch: 'main',
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'builtin',
          agentType: 'codex',
        },
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/create');
      expect(result.data.project).toEqual({
        kind: 'github',
        repoFullName: 'owner/repo',
        branch: 'main',
      });
    }
  });

  it('accepts legacy top-level githubRepo without branch and defaults to main', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/create',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        githubRepo: 'owner/repo',
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'builtin',
          agentType: 'codex',
        },
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/create');
      expect(result.data.project).toEqual({
        kind: 'github',
        repoFullName: 'owner/repo',
        branch: 'main',
      });
    }
  });

  it('accepts legacy local project without branch and preserves missing branch', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/create',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        project: {
          kind: 'local',
          localProjectId: 'local-project-1',
        },
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'builtin',
          agentType: 'codex',
        },
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/create');
      expect(result.data.project).toEqual({
        kind: 'local',
        localProjectId: 'local-project-1',
      });
    }
  });
});

describe('safeParseServerToMachine legacy acpSessionConfig compatibility', () => {
  it('accepts legacy acpSessionConfig with only agentType and normalizes cliType=builtin', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/chat',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        project: {
          kind: 'github',
          repoFullName: 'owner/repo',
          branch: 'main',
        },
        acpSessionConfig: {
          prompt: 'hello',
          agentType: 'codex',
          chatMode: 'agent',
        },
        userTurnId: 'turn-1',
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/chat');
      expect(result.data.acpSessionConfig.cliType).toBe('builtin');
      expect(result.data.acpSessionConfig.agentType).toBe('codex');
      expect(result.data.acpSessionConfig).not.toHaveProperty('chatMode');
    }
  });

  it('accepts mixed legacy acpSessionConfig with cliType=codex and no agentType', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/chat',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        project: {
          kind: 'github',
          repoFullName: 'owner/repo',
          branch: 'main',
        },
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'codex',
        },
        userTurnId: 'turn-1',
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/chat');
      expect(result.data.acpSessionConfig.cliType).toBe('builtin');
      expect(result.data.acpSessionConfig.agentType).toBe('codex');
    }
  });

  it('prefers legacy agentType when both legacy cliType and agentType are present', () => {
    const result = safeParseServerToMachine(
      JSON.stringify({
        type: 'session/chat',
        sessionId: 'session-1',
        machineId: 'machine-1',
        workspaceId: 'workspace-1',
        project: {
          kind: 'github',
          repoFullName: 'owner/repo',
          branch: 'main',
        },
        acpSessionConfig: {
          prompt: 'hello',
          cliType: 'claude',
          agentType: 'codex',
        },
        userTurnId: 'turn-1',
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.com',
      })
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe('session/chat');
      expect(result.data.acpSessionConfig.cliType).toBe('builtin');
      expect(result.data.acpSessionConfig.agentType).toBe('codex');
    }
  });
});

describe('session-image thumbnail path', () => {
  it('clamps untrusted thumbnail query options the same way the builder does', () => {
    expect(
      parseSessionImageThumbnailOptions(
        new URLSearchParams({ width: 'nope', height: '100000', fit: 'squish', quality: '0' })
      )
    ).toEqual({ width: 512, height: 4096, fit: 'scale-down', quality: 1 });

    // Absent height keeps the aspect ratio; a blank one falls back to the width.
    expect(parseSessionImageThumbnailOptions(new URLSearchParams({ width: '180' }))).toEqual({
      width: 180,
      height: undefined,
      fit: 'scale-down',
      quality: 85,
    });
    expect(
      parseSessionImageThumbnailOptions(new URLSearchParams({ width: '180', height: '' }))
    ).toEqual({ width: 180, height: 180, fit: 'scale-down', quality: 85 });
  });
});

describe('operation_progress message schema', () => {
  it.each(['session_create', 'session_create_many', 'session_chat', 'session_chat_many'] as const)(
    'accepts operationKind %s',
    (operationKind) => {
      const parsed = MessageContentSchema.safeParse({
        type: 'operation_progress',
        operationId: 'op-1',
        operationKind,
        items: [
          {
            target: { sessionId: 'session-1', userTurnId: 'turn-1' },
            label: 'Follow up',
            status: 'running',
          },
        ],
      });
      expect(parsed.success).toBe(true);
    }
  );

  it('rejects unknown operationKind values', () => {
    const parsed = MessageContentSchema.safeParse({
      type: 'operation_progress',
      operationId: 'op-1',
      operationKind: 'session_unknown',
      items: [
        {
          target: { sessionId: 'session-1', userTurnId: 'turn-1' },
          status: 'running',
        },
      ],
    });
    expect(parsed.success).toBe(false);
  });

  it('enforces standalone vs tracked-turn XOR on LodyOperationItemSchema and retains _lodyStandaloneCreate', () => {
    const target = { sessionId: 'session-1', userTurnId: 'turn-1' };
    expect(
      LodyOperationItemSchema.safeParse({ status: 'succeeded', target, standalone: true }).success
    ).toBe(true);
    expect(
      LodyOperationItemSchema.safeParse({ status: 'succeeded', target, assistantTurnId: 'a-1' })
        .success
    ).toBe(true);
    expect(LodyOperationItemSchema.safeParse({ status: 'succeeded', target }).success).toBe(false);
    expect(
      LodyOperationItemSchema.safeParse({
        status: 'succeeded',
        target,
        standalone: true,
        assistantTurnId: 'a-1',
      }).success
    ).toBe(false);

    expect(
      SessionHistoryInputConfigSchema.parse({ _lodyStandaloneCreate: true })._lodyStandaloneCreate
    ).toBe(true);
    expect(
      normalizeSessionTurnInputConfig({ _lodyStandaloneCreate: true })?._lodyStandaloneCreate
    ).toBe(true);
    expect(normalizeSessionTurnInputConfig({ _lodyStandaloneCreate: false })).toBeUndefined();
  });
});

describe('BuiltinRuntimeOverridesSchema piExtensions validation', () => {
  it('accepts absolute and home-relative extension paths and rejects relative, flag, or NUL paths', () => {
    for (const valid of [
      '/Users/alice/.pi/agent/extensions/my-ext.ts',
      '~/extensions/my-ext.ts',
      '~\\extensions\\my-ext.ts',
      'C:\\Users\\alice\\ext.ts',
      '\\\\server\\share\\ext.ts',
    ]) {
      expect(
        BuiltinRuntimeOverridesSchema.safeParse({ piExtensions: [valid] }).success,
        valid
      ).toBe(true);
    }

    for (const invalid of [
      '',
      '   ',
      './evil.js',
      '../evil.js',
      'relative/ext.ts',
      '--inspect=0.0.0.0:9229',
      '-e',
      '/tmp/ext\0.ts',
    ]) {
      expect(
        BuiltinRuntimeOverridesSchema.safeParse({ piExtensions: [invalid] }).success,
        invalid
      ).toBe(false);
    }
  });
});

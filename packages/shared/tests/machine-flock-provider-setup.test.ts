import { describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
  assertManagedAgentAccountProfileConfig,
  encodeAgentAccountProfileConfig,
} from '../src/agent-account-profile';
import {
  CodexAuthProfileSchema,
  encodeCodexProfileConfig,
  CODEX_PROFILE_LEGACY_LAUNCH_GUARD,
} from '../src/codex-auth-profile';
import type { AgentConfigId, MachineId } from '../src/ids';
import {
  machineFlockKeys,
  parseMachineFlockRow,
  type ProviderSetupTask,
} from '../src/machine-flock';

const setupId = 'setup-1' as AgentConfigId;
const machineId = 'machine-1' as MachineId;

const setup: ProviderSetupTask = {
  v: 1,
  id: setupId,
  machineId,
  config: {
    id: setupId,
    machineId,
    name: 'Codex',
    description: undefined,
    cliType: 'builtin',
    agentType: 'codex',
    env: {},
    prompt: '',
  },
  status: 'queued',
  attempt: 1,
  createdAt: 10,
  updatedAt: 10,
};

describe('machine flock provider setup rows', () => {
  it('retains nonsecret managed identity and strips only its exact legacy executable guard', () => {
    const config = {
      ...setup.config,
      codexAuth: {
        mode: 'api-key' as const,
        profileId: 'b15bb9a7-d3a5-4438-9f5b-d953dfdc046c',
        baseUrl: 'https://relay.example.invalid/v1/',
      },
    };
    const persisted = encodeCodexProfileConfig(config);
    expect(persisted.runtimeOverrides?.codexPath).toBe(CODEX_PROFILE_LEGACY_LAUNCH_GUARD);
    const parsed = parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
      ...setup,
      config: persisted,
    });
    expect(parsed?.value).toMatchObject({
      config: { codexAuth: { ...config.codexAuth, baseUrl: 'https://relay.example.invalid/v1' } },
    });
    if (!parsed) throw new Error('Managed setup did not parse');
    expect((parsed.value as ProviderSetupTask).config.runtimeOverrides).toBeUndefined();
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
        ...setup,
        config: { ...persisted, runtimeOverrides: { codexPath: '/tmp/foreign' } },
      })
    ).toBeUndefined();
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
        ...setup,
        config: { ...persisted, env: { openai_api_key: 'synthetic-secret' } },
      })
    ).toBeUndefined();
  });

  it('rejects unsafe endpoint and credential fields as structured validation errors', () => {
    const profile = { mode: 'api-key', profileId: 'b15bb9a7-d3a5-4438-9f5b-d953dfdc046c' };
    for (const baseUrl of [
      'bad',
      'http://remote.example/v1',
      'https://user:secret@relay.example/v1',
      'https://relay.example/v1?token=secret',
    ]) {
      expect(CodexAuthProfileSchema.safeParse({ ...profile, baseUrl }).success).toBe(false);
    }
    expect(
      CodexAuthProfileSchema.safeParse({ ...profile, baseUrl: 'http://127.0.0.1:1234/v1' }).success
    ).toBe(true);
    expect(
      CodexAuthProfileSchema.safeParse({
        ...profile,
        baseUrl: 'https://relay.example/v1',
        apiKey: 'synthetic',
      }).success
    ).toBe(false);
  });

  it('rejects a setup whose key and future config identity do not match', () => {
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup('other' as AgentConfigId), setup)
    ).toBeUndefined();
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
        ...setup,
        config: { ...setup.config, machineId: 'other-machine' },
      })
    ).toBeUndefined();
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
        ...setup,
        config: { ...setup.config, cliType: 'registry', agentType: 'cursor' },
      })
    ).toBeUndefined();
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
        ...setup,
        config: {
          ...setup.config,
          runtimeOverrides: { codexPath: '/tmp/untrusted-codex' },
        },
      })
    ).toBeUndefined();
  });

  it('rejects secrets-shaped transient auth fields instead of preserving them', () => {
    const parsed = parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
      ...setup,
      authorizationUrl: 'https://provider.example/secret',
      userCode: 'ABCD-EFGH',
    });
    expect(parsed?.value).toEqual(setup);
    expect(parsed?.value).not.toHaveProperty('authorizationUrl');
    expect(parsed?.value).not.toHaveProperty('userCode');
  });

  it('round-trips managed agent account profiles and rejects overrides and restricted agents', () => {
    const profileId = '95f3c867-51f6-4347-9382-6fd3eb4c1e4a';
    const overrideCases = [
      { agentType: 'claude', guardKey: 'claudeCodeExecutable' as const },
      { agentType: 'grok', guardKey: 'grokPath' as const },
    ];
    for (const { agentType, guardKey } of overrideCases) {
      const config = {
        ...setup.config,
        agentType,
        name: agentType,
        accountProfile: { mode: 'oauth' as const, profileId },
        profileSharedAssets: true,
      };
      const persisted = encodeAgentAccountProfileConfig(config);
      expect(persisted.runtimeOverrides?.[guardKey]).toBe(
        AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD
      );
      const parsed = parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
        ...setup,
        config: persisted,
      });
      expect(parsed?.value).toBeDefined();
      const parsedConfig = (parsed!.value as ProviderSetupTask).config;
      expect(parsedConfig.accountProfile).toEqual({ mode: 'oauth', profileId });
      expect(parsedConfig.profileSharedAssets).toBe(true);
      expect(parsedConfig.runtimeOverrides).toBeUndefined();

      expect(
        parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
          ...setup,
          config: { ...persisted, runtimeOverrides: { [guardKey]: '/tmp/foreign' } },
        })
      ).toBeUndefined();
    }

    const minimaxConfig = {
      ...setup.config,
      agentType: 'minimax',
      name: 'minimax',
      accountProfile: { mode: 'oauth' as const, profileId },
      profileSharedAssets: true,
    };
    const persistedMinimax = encodeAgentAccountProfileConfig(minimaxConfig);
    expect(persistedMinimax.env.MINIMAX_CODE_PATH).toBe(AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD);
    const parsedMinimax = parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
      ...setup,
      config: persistedMinimax,
    });
    expect(parsedMinimax?.value).toBeDefined();
    const parsedMinimaxConfig = (parsedMinimax!.value as ProviderSetupTask).config;
    expect(parsedMinimaxConfig.accountProfile).toEqual({ mode: 'oauth', profileId });
    expect(parsedMinimaxConfig.profileSharedAssets).toBe(true);
    expect(parsedMinimaxConfig.env).toEqual({});
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
        ...setup,
        config: { ...persistedMinimax, env: { MINIMAX_CODE_PATH: '/tmp/foreign-mcode' } },
      })
    ).toBeUndefined();
    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
        ...setup,
        config: { ...persistedMinimax, runtimeOverrides: { claudeCodeExecutable: '/tmp/foreign' } },
      })
    ).toBeUndefined();

    for (const restrictedAgent of ['antigravity', 'kimi'] as const) {
      expect(() =>
        assertManagedAgentAccountProfileConfig({
          ...setup.config,
          agentType: restrictedAgent,
          accountProfile: { mode: 'oauth', profileId },
        })
      ).toThrow();
      expect(
        parseMachineFlockRow(machineFlockKeys.providerSetup(setup.id), {
          ...setup,
          config: {
            ...setup.config,
            agentType: restrictedAgent,
            accountProfile: { mode: 'oauth', profileId },
          },
        })
      ).toBeUndefined();
    }

    expect(() =>
      assertManagedAgentAccountProfileConfig({
        ...setup.config,
        agentType: 'claude',
        accountProfile: { mode: 'oauth', profileId },
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic' },
      })
    ).toThrow();
    expect(() =>
      assertManagedAgentAccountProfileConfig({
        ...setup.config,
        agentType: 'minimax',
        accountProfile: { mode: 'oauth', profileId },
        env: { MINIMAX_DATA_DIR: '/tmp/other' },
      })
    ).toThrow();
    expect(() =>
      assertManagedAgentAccountProfileConfig({
        ...setup.config,
        agentType: 'minimax',
        accountProfile: { mode: 'oauth', profileId },
        env: { MCODE_PROVIDER_API_KEY: 'synthetic' },
      })
    ).toThrow();
    expect(() =>
      assertManagedAgentAccountProfileConfig({
        ...setup.config,
        agentType: 'claude',
        profileSharedAssets: true,
      })
    ).toThrow();
    expect(() =>
      assertManagedAgentAccountProfileConfig({
        ...setup.config,
        codexAuth: { mode: 'chatgpt', profileId },
        env: { XDG_DATA_HOME: '/tmp/other-xdg' },
      })
    ).toThrow();
    expect(() =>
      assertManagedAgentAccountProfileConfig({
        ...setup.config,
        codexAuth: { mode: 'chatgpt', profileId },
        brandId: 'deepseek',
      })
    ).toThrow();
  });

  it('sanitizes failureDetail and drops invalid non-string values on provider setup rows', () => {
    const parsed = parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
      ...setup,
      status: 'failed',
      failureCode: 'verification-failed',
      failureDetail:
        'ACP handshake\nfailed at https://auth.example.test/oauth?code=secret Bearer tok_123456 api_key=sk-1234567890abcdef',
    });
    expect(parsed?.value).toMatchObject({
      status: 'failed',
      failureCode: 'verification-failed',
    });
    const detail = (parsed?.value as ProviderSetupTask).failureDetail;
    expect(detail).toBeDefined();
    expect(detail).not.toContain('\n');
    expect(detail).not.toContain('https://');
    expect(detail).not.toContain('tok_123456');
    expect(detail).not.toContain('sk-1234567890abcdef');

    const longDetail = parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
      ...setup,
      status: 'failed',
      failureCode: 'verification-failed',
      failureDetail: 'x'.repeat(400),
    });
    expect((longDetail?.value as ProviderSetupTask).failureDetail?.length).toBeLessThanOrEqual(240);

    expect(
      parseMachineFlockRow(machineFlockKeys.providerSetup(setupId), {
        ...setup,
        status: 'failed',
        failureCode: 'verification-failed',
        failureDetail: { raw: 'object' },
      })
    ).toBeUndefined();
  });
});

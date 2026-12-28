import { describe, expect, it } from 'vitest';
import {
  MANAGED_ACCOUNT_PROFILE_AGENT_TYPES,
  MULTI_ACCOUNT_RESTRICTED_AGENT_TYPES,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
} from '@lody/shared';
import {
  applyAccountModeSelection,
  countExistingNativeBuiltinProviders,
  effectiveRuntimeOverridesForAccountMode,
  getRestrictedAccountModeMessage,
  resolveBuiltinAccountModeState,
} from './agent-account-mode';

const machineId = 'machine-1' as MachineId;
const fakeT = ((key: string, fallback?: string) => fallback ?? key) as never;

describe('agent-account-mode policy', () => {
  it.each(['codex', ...MANAGED_ACCOUNT_PROFILE_AGENT_TYPES])(
    'defaults first %s provider to machine default and second to isolated profile when supported',
    (agentType) => {
      const first = resolveBuiltinAccountModeState({
        modeKind: 'create',
        cliType: 'builtin',
        agentType,
        isPreset: false,
        isMagpie: false,
        supportsCodexProfiles: true,
        supportsAgentProfiles: true,
        existingSameAgentCount: 0,
        explicitSelection: null,
        draftProfileId: 'draft-uuid',
      });
      expect(first.hasIsolatedAccount).toBe(false);
      expect(first.showSharedDefaultWarning).toBe(false);

      const second = resolveBuiltinAccountModeState({
        modeKind: 'create',
        cliType: 'builtin',
        agentType,
        isPreset: false,
        isMagpie: false,
        supportsCodexProfiles: true,
        supportsAgentProfiles: true,
        existingSameAgentCount: 1,
        explicitSelection: null,
        draftProfileId: 'draft-uuid',
      });
      expect(second.hasIsolatedAccount).toBe(true);
      expect(second.showSharedDefaultWarning).toBe(false);
      if (agentType === 'codex') {
        expect(second.policy).toEqual({ kind: 'codex', selectedTab: 'chatgpt' });
        expect(second.codexAuth).toEqual({ mode: 'chatgpt', profileId: 'draft-uuid' });
      } else {
        expect(second.policy).toEqual({
          kind: 'managed-oauth',
          agentType,
          selectedTab: 'oauth',
        });
        expect(second.accountProfile).toEqual({ mode: 'oauth', profileId: 'draft-uuid' });
      }
    }
  );

  it('excludes presets, branded/Magpie routes, and unsupported machines, while flagging unsupported edits', () => {
    const preset = resolveBuiltinAccountModeState({
      modeKind: 'create',
      cliType: 'builtin',
      agentType: 'claude',
      isPreset: true,
      brandId: 'deepseek',
      isMagpie: false,
      supportsCodexProfiles: true,
      supportsAgentProfiles: true,
      existingSameAgentCount: 2,
      explicitSelection: null,
      draftProfileId: 'draft-uuid',
    });
    expect(preset.policy).toEqual({ kind: 'none' });
    expect(preset.hasIsolatedAccount).toBe(false);

    const legacyMachineCreate = resolveBuiltinAccountModeState({
      modeKind: 'create',
      cliType: 'builtin',
      agentType: 'minimax',
      isPreset: false,
      isMagpie: false,
      supportsCodexProfiles: false,
      supportsAgentProfiles: false,
      existingSameAgentCount: 2,
      explicitSelection: null,
      draftProfileId: 'draft-uuid',
    });
    expect(legacyMachineCreate.policy).toEqual({ kind: 'none' });
    expect(legacyMachineCreate.hasIsolatedAccount).toBe(false);

    const legacyEdit = resolveBuiltinAccountModeState({
      modeKind: 'edit',
      cliType: 'builtin',
      agentType: 'claude',
      isPreset: false,
      isMagpie: false,
      supportsCodexProfiles: false,
      supportsAgentProfiles: false,
      existingSameAgentCount: 0,
      explicitSelection: null,
      draftProfileId: 'draft-uuid',
      formAccountProfile: { mode: 'oauth', profileId: 'saved-uuid' },
    });
    expect(legacyEdit.unsupportedProfile).toBe(true);
  });

  it('clears runtimeOverrides when switching to isolated mode and masks stale overrides in isolated state', () => {
    const updated = applyAccountModeSelection(
      {
        runtimeOverrides: { claudeCodeExecutable: '/custom/claude' },
      },
      'oauth',
      'draft-uuid'
    );
    expect(updated.accountProfile).toEqual({ mode: 'oauth', profileId: 'draft-uuid' });
    expect(updated.runtimeOverrides).toBeUndefined();

    const reverted = applyAccountModeSelection(
      {
        ...updated,
        profileSharedAssets: true,
      },
      'default',
      'draft-uuid'
    );
    expect(reverted.accountProfile).toBeUndefined();
    expect(reverted.profileSharedAssets).toBeUndefined();

    expect(
      effectiveRuntimeOverridesForAccountMode(true, { codexPath: '/custom/codex' })
    ).toBeUndefined();
    expect(effectiveRuntimeOverridesForAccountMode(false, { codexPath: '/custom/codex' })).toEqual({
      codexPath: '/custom/codex',
    });
  });

  it('keeps restricted ToS agents on machine-default auth with localized single and multi-add messages', () => {
    for (const agentType of MULTI_ACCOUNT_RESTRICTED_AGENT_TYPES) {
      const single = resolveBuiltinAccountModeState({
        modeKind: 'create',
        cliType: 'builtin',
        agentType,
        isPreset: false,
        isMagpie: false,
        supportsCodexProfiles: true,
        supportsAgentProfiles: true,
        existingSameAgentCount: 0,
        explicitSelection: 'oauth',
        draftProfileId: 'draft-uuid',
      });
      expect(single.policy).toEqual({ kind: 'restricted', agentType, multipleProviders: false });
      expect(single.hasIsolatedAccount).toBe(false);
      expect(getRestrictedAccountModeMessage(agentType, false, fakeT)).toContain(
        'Terms of Service'
      );
      expect(getRestrictedAccountModeMessage(agentType, true, fakeT)).toContain(
        "shares the machine's default login"
      );
    }
  });

  it('counts only native builtin configs and setups on the target machine', () => {
    const configs: Array<
      Pick<
        AgentConfigMeta,
        'id' | 'machineId' | 'cliType' | 'agentType' | 'brandId' | 'magpieGatewayUrl'
      >
    > = [
      { id: 'c1' as AgentConfigId, machineId, cliType: 'builtin', agentType: 'claude' },
      {
        id: 'c2' as AgentConfigId,
        machineId,
        cliType: 'builtin',
        agentType: 'claude',
        brandId: 'deepseek',
      },
      {
        id: 'c3' as AgentConfigId,
        machineId: 'other' as MachineId,
        cliType: 'builtin',
        agentType: 'claude',
      },
    ];
    const setups = [
      {
        id: 'c1',
        machineId,
        config: { cliType: 'builtin' as const, agentType: 'claude' },
      },
      {
        id: 's2',
        machineId,
        config: { cliType: 'builtin' as const, agentType: 'claude' },
      },
    ];
    expect(countExistingNativeBuiltinProviders(configs, setups, machineId, 'claude')).toBe(2);
    expect(countExistingNativeBuiltinProviders(configs, setups, machineId, 'claude', 's2')).toBe(1);
  });
});

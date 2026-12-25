import type { TFunction } from 'i18next';
import {
  hasManagedAccountProfile,
  isManagedAccountProfileAgentType,
  isMultiAccountRestrictedAgentType,
  type AgentAccountProfile,
  type AgentConfigCliType,
  type AgentConfigMeta,
  type BuiltinRuntimeOverrides,
  type CodexAuthProfile,
  type ManagedAccountProfileAgentType,
  type MultiAccountRestrictedAgentType,
  type ProviderSetupTask,
} from '@lody/shared';

export type BuiltinAccountModeSelection = 'default' | 'chatgpt' | 'api-key' | 'oauth';

export type BuiltinAccountModePolicy =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'restricted';
      readonly agentType: MultiAccountRestrictedAgentType;
      readonly multipleProviders: boolean;
    }
  | {
      readonly kind: 'codex';
      readonly selectedTab: 'default' | 'chatgpt' | 'api-key';
    }
  | {
      readonly kind: 'managed-oauth';
      readonly agentType: ManagedAccountProfileAgentType;
      readonly selectedTab: 'default' | 'oauth';
    };

export type BuiltinAccountModeState = {
  readonly policy: BuiltinAccountModePolicy;
  readonly codexAuth: CodexAuthProfile | undefined;
  readonly accountProfile: AgentAccountProfile | undefined;
  readonly hasIsolatedAccount: boolean;
  readonly unsupportedProfile: boolean;
  readonly showSharedDefaultWarning: boolean;
};

export function countExistingNativeBuiltinProviders(
  configs: ReadonlyArray<
    Pick<
      AgentConfigMeta,
      'id' | 'machineId' | 'cliType' | 'agentType' | 'brandId' | 'magpieGatewayUrl' | 'accountKind'
    >
  >,
  setups: ReadonlyArray<{
    readonly id: string;
    readonly machineId: string;
    readonly config: Pick<
      ProviderSetupTask['config'],
      'cliType' | 'agentType' | 'brandId' | 'magpieGatewayUrl' | 'accountKind'
    >;
  }>,
  machineId: string,
  agentType: string,
  excludeId?: string
): number {
  const seen = new Set<string>();
  const matches = (
    id: string,
    targetMachineId: string,
    config: {
      cliType: AgentConfigCliType;
      agentType: string;
      brandId?: string;
      magpieGatewayUrl?: string;
      accountKind?: AgentConfigMeta['accountKind'];
    }
  ) =>
    id !== excludeId &&
    targetMachineId === machineId &&
    config.cliType === 'builtin' &&
    config.agentType === agentType &&
    !config.brandId &&
    !config.magpieGatewayUrl &&
    config.accountKind !== 'gateway';

  for (const config of configs) {
    if (matches(config.id, config.machineId, config)) seen.add(config.id);
  }
  for (const setup of setups) {
    if (matches(setup.id, setup.machineId, setup.config)) seen.add(setup.id);
  }
  return seen.size;
}

export function resolveBuiltinAccountModeState(input: {
  modeKind: 'create' | 'edit';
  cliType: AgentConfigCliType;
  agentType: string;
  isPreset: boolean;
  brandId?: string;
  isMagpie: boolean;
  supportsCodexProfiles: boolean;
  supportsAgentProfiles: boolean;
  existingSameAgentCount: number;
  explicitSelection: BuiltinAccountModeSelection | null;
  draftProfileId: string;
  formCodexAuth?: CodexAuthProfile;
  formAccountProfile?: AgentAccountProfile;
}): BuiltinAccountModeState {
  const nativeBuiltin =
    input.cliType === 'builtin' && !input.isPreset && !input.brandId && !input.isMagpie;

  if (nativeBuiltin && isMultiAccountRestrictedAgentType(input.agentType)) {
    const unsupportedProfile = Boolean(
      (input.formCodexAuth && !input.supportsCodexProfiles) ||
        (input.formAccountProfile && !input.supportsAgentProfiles)
    );
    return {
      policy: {
        kind: 'restricted',
        agentType: input.agentType,
        multipleProviders: input.modeKind === 'create' && input.existingSameAgentCount > 0,
      },
      codexAuth: input.formCodexAuth,
      accountProfile: input.formAccountProfile,
      hasIsolatedAccount: Boolean(input.formCodexAuth || input.formAccountProfile),
      unsupportedProfile,
      showSharedDefaultWarning: false,
    };
  }

  if (nativeBuiltin && input.agentType === 'codex' && input.supportsCodexProfiles) {
    let codexAuth: CodexAuthProfile | undefined;
    if (input.modeKind === 'edit') {
      codexAuth = input.formCodexAuth;
    } else if (input.explicitSelection === 'default') {
      codexAuth = undefined;
    } else if (input.explicitSelection === 'chatgpt') {
      codexAuth =
        input.formCodexAuth?.mode === 'chatgpt'
          ? input.formCodexAuth
          : { mode: 'chatgpt', profileId: input.draftProfileId };
    } else if (input.explicitSelection === 'api-key') {
      codexAuth =
        input.formCodexAuth?.mode === 'api-key'
          ? input.formCodexAuth
          : {
              mode: 'api-key',
              profileId: input.draftProfileId,
              baseUrl: 'https://api.openai.com/v1',
            };
    } else {
      codexAuth =
        input.formCodexAuth ??
        (input.existingSameAgentCount > 0
          ? { mode: 'chatgpt', profileId: input.draftProfileId }
          : undefined);
    }

    const selectedTab: 'default' | 'chatgpt' | 'api-key' = codexAuth ? codexAuth.mode : 'default';
    return {
      policy: { kind: 'codex', selectedTab },
      codexAuth,
      accountProfile: undefined,
      hasIsolatedAccount: Boolean(codexAuth),
      unsupportedProfile: Boolean(codexAuth && !input.supportsCodexProfiles),
      showSharedDefaultWarning:
        input.modeKind === 'create' && input.existingSameAgentCount > 0 && !codexAuth,
    };
  }

  if (
    nativeBuiltin &&
    isManagedAccountProfileAgentType(input.agentType) &&
    input.supportsAgentProfiles
  ) {
    let accountProfile: AgentAccountProfile | undefined;
    if (input.modeKind === 'edit') {
      accountProfile = input.formAccountProfile;
    } else if (input.explicitSelection === 'default') {
      accountProfile = undefined;
    } else if (input.explicitSelection === 'oauth') {
      accountProfile = input.formAccountProfile ?? {
        mode: 'oauth',
        profileId: input.draftProfileId,
      };
    } else {
      accountProfile =
        input.formAccountProfile ??
        (input.existingSameAgentCount > 0
          ? { mode: 'oauth', profileId: input.draftProfileId }
          : undefined);
    }

    return {
      policy: {
        kind: 'managed-oauth',
        agentType: input.agentType,
        selectedTab: accountProfile ? 'oauth' : 'default',
      },
      codexAuth: undefined,
      accountProfile,
      hasIsolatedAccount: Boolean(accountProfile),
      unsupportedProfile: Boolean(accountProfile && !input.supportsAgentProfiles),
      showSharedDefaultWarning:
        input.modeKind === 'create' && input.existingSameAgentCount > 0 && !accountProfile,
    };
  }

  const codexAuth = input.formCodexAuth;
  const accountProfile = input.formAccountProfile;
  const hasIsolatedAccount = hasManagedAccountProfile({ codexAuth, accountProfile });
  const unsupportedProfile = Boolean(
    (codexAuth && !input.supportsCodexProfiles) ||
      (accountProfile && !input.supportsAgentProfiles)
  );
  return {
    policy: { kind: 'none' },
    codexAuth,
    accountProfile,
    hasIsolatedAccount,
    unsupportedProfile,
    showSharedDefaultWarning: false,
  };
}

export type AccountModeFormFields = {
  codexAuth?: CodexAuthProfile;
  accountProfile?: AgentAccountProfile;
  profileSharedAssets?: boolean;
  runtimeOverrides?: BuiltinRuntimeOverrides;
};

export function applyAccountModeSelection<T extends AccountModeFormFields>(
  prev: T,
  selection: BuiltinAccountModeSelection,
  draftProfileId: string
): T & AccountModeFormFields {
  switch (selection) {
    case 'default':
      return {
        ...prev,
        codexAuth: undefined,
        accountProfile: undefined,
        profileSharedAssets: undefined,
      };
    case 'chatgpt':
      return {
        ...prev,
        codexAuth: { mode: 'chatgpt', profileId: draftProfileId },
        accountProfile: undefined,
        runtimeOverrides: undefined,
      };
    case 'api-key':
      return {
        ...prev,
        codexAuth: {
          mode: 'api-key',
          profileId: draftProfileId,
          baseUrl: 'https://api.openai.com/v1',
        },
        accountProfile: undefined,
        runtimeOverrides: undefined,
      };
    case 'oauth':
      return {
        ...prev,
        codexAuth: undefined,
        accountProfile: { mode: 'oauth', profileId: draftProfileId },
        runtimeOverrides: undefined,
      };
  }
}

export function effectiveRuntimeOverridesForAccountMode(
  hasIsolatedAccount: boolean,
  runtimeOverrides: BuiltinRuntimeOverrides | undefined
): BuiltinRuntimeOverrides | undefined {
  return hasIsolatedAccount ? undefined : runtimeOverrides;
}

export function getRestrictedAccountModeMessage(
  agentType: MultiAccountRestrictedAgentType,
  multipleProviders: boolean,
  t: TFunction
): string {
  switch (agentType) {
    case 'antigravity':
      return multipleProviders
        ? t(
            'settings.agent.accountMode.restrictedMultiAdd.antigravity',
            "Multi-account isolation is unavailable for Antigravity to comply with Google Antigravity's Terms of Service. This provider shares the machine's default login; use multiple providers only for different models or launch settings."
          )
        : t(
            'settings.agent.accountMode.restricted.antigravity',
            "Uses this machine's default Antigravity login. Isolated multi-account sign-in is disabled to comply with Google Antigravity's Terms of Service."
          );
    case 'kimi':
      return multipleProviders
        ? t(
            'settings.agent.accountMode.restrictedMultiAdd.kimi',
            "Multi-account isolation is unavailable for Kimi Code to comply with Moonshot AI's Terms of Service. This provider shares the machine's default login; use multiple providers only for different models or launch settings."
          )
        : t(
            'settings.agent.accountMode.restricted.kimi',
            "Uses this machine's default Kimi Code login. Isolated multi-account sign-in is disabled to comply with Moonshot AI's Terms of Service."
          );
  }
}

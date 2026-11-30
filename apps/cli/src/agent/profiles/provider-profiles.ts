/**
 * Host-level provider launch and permission profiles (`profiles/provider-profiles.ts`).
 *
 * Pure policy helpers operating solely on Lody's protocol-neutral `@lody/shared`
 * and `@lody/shared/agent-domain` types, with zero imports from `@agentclientprotocol/sdk`
 * or `acp-extension-core`.
 */

import type { AgentConfigCliType } from '@lody/shared';
import type {
  DomainConfigOption,
  PermissionOptionChoice,
  PermissionResolution,
} from '@lody/shared/agent-domain';
import { isAntigravityServer } from '../antigravity-background';

/** Minimal provider identity descriptor supplied by Agent Config / Session config. */
export interface ProviderIdentityRef {
  readonly cliType: AgentConfigCliType;
  readonly agentType: string;
}

/**
 * Default client `terminal` capability advertisement.
 * Builtin Grok defaults to `false` so its adapter executes commands via its native local runner.
 */
export const resolveDefaultTerminalCapabilityEnabled = (
  agentConfig?: ProviderIdentityRef,
  explicitOverride?: boolean
): boolean => {
  if (explicitOverride !== undefined) return explicitOverride;
  return !(agentConfig?.cliType === 'builtin' && agentConfig.agentType === 'grok');
};

/**
 * Whether the upstream runtime compares workspace edit paths by `realpath` against raw `cwd`
 * (Antigravity rejects symlinked macOS `/tmp` or `/var/folders` edits unless `cwd` is resolved).
 */
export const shouldResolveRealpathSessionCwd = (args: {
  readonly agentConfig?: ProviderIdentityRef;
  readonly agentInfo?: { readonly name?: string | null; readonly title?: string | null };
}): boolean =>
  isAntigravityServer({
    agentConfig: args.agentConfig,
    agentInfo: args.agentInfo ? { name: args.agentInfo.name } : undefined,
  });

/**
 * Grok's official TUI policy for `permission_mode === 'always-approve'`:
 * automatically selects `allow_once` (never a lasting grant) for non-question tool permissions,
 * and cancels already-queued pending requests that lack `allow_once`.
 */
export const resolveBuiltinAutomaticPermissionDecision = (args: {
  readonly agentConfig?: ProviderIdentityRef;
  readonly configOptions: readonly DomainConfigOption[];
  readonly options: readonly PermissionOptionChoice[];
  readonly isQuestionPrompt: boolean;
  readonly pending: boolean;
}): PermissionResolution | undefined => {
  if (
    args.agentConfig?.cliType !== 'builtin' ||
    args.agentConfig.agentType !== 'grok' ||
    args.isQuestionPrompt
  ) {
    return undefined;
  }
  const permissionMode = args.configOptions.find((opt) => opt.configId === 'permission_mode');
  if (permissionMode?.type !== 'select' || permissionMode.currentValue !== 'always-approve') {
    return undefined;
  }
  const allowOnce = args.options.find((opt) => opt.kind === 'allow_once');
  if (allowOnce) {
    return { outcome: 'selected', optionId: allowOnce.optionId };
  }
  return args.pending ? { outcome: 'cancelled' } : undefined;
};

/**
 * Whether a V1 builtin runtime advertises `loadSession` only for history import and must
 * prefer `session/resume` during live session restoration so prior turns are not replayed.
 */
export const prefersV1ResumeOverLoad = (agentConfig?: ProviderIdentityRef): boolean =>
  agentConfig?.cliType === 'builtin' &&
  (agentConfig.agentType === 'kimi' || agentConfig.agentType === 'pi');

/**
 * Whether V1 permission/sandbox mode switches must invoke legacy `session/set_mode`
 * directly instead of routing through generic `session/set_config_option`.
 */
export const usesLegacyV1ProtocolSetMode = (agentConfig?: ProviderIdentityRef): boolean =>
  agentConfig?.agentType === 'codex';

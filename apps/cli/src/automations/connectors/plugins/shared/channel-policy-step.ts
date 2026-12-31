import type { ConnectorSetupCardStep } from '../../types';
import channelPolicyTemplate from './channel-policy.genui?raw';

/**
 * Shared channel routing & isolation policy GenUI card step reused across all
 * channel connector plugins (Discord, Feishu, and future IM channels).
 * Driven dynamically by `CTX.displayName`, `CTX.supportsThreads`, `CTX.channel`,
 * and `CTX.knownGroups` so provider policy cards never drift.
 */
export function createChannelPolicySetupStep(displayName: string): ConnectorSetupCardStep {
  return {
    id: 'policy',
    title: `Configure ${displayName} Routing & Isolation`,
    summary: `Configure DM, group @mention, conversation isolation scope, and authorized chat allowlist for ${displayName}.`,
    genuiTemplate: channelPolicyTemplate,
  };
}

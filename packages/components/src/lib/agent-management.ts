import type { TFunction } from 'i18next';
import { machineOwnsAgentConfig, type MachineProtocolCapabilities } from '@lody/shared';
import { workspaceFeatureUnavailableMessage } from './workspace-feature';

export type AgentManagementBlock = 'not-owner' | 'outdated' | 'offline' | 'no-channel';

/**
 * Why this device cannot add, change or sign in to a machine's Agents in an encrypted
 * workspace. A display verdict only: the machine authorizes every request itself.
 */
export function resolveAgentManagementBlock(input: {
  encrypted: boolean;
  isLocal: boolean;
  online: boolean;
  channelAvailable: boolean;
  accountId: string | null | undefined;
  machine:
    | { ownerUserId?: string; protocolCapabilities?: MachineProtocolCapabilities }
    | null
    | undefined;
}): AgentManagementBlock | undefined {
  if (!input.encrypted) return undefined;
  if (!input.isLocal && (!input.accountId || input.machine?.ownerUserId !== input.accountId))
    return 'not-owner';
  if (!machineOwnsAgentConfig(input.machine)) return 'outdated';
  if (input.isLocal) return undefined;
  if (!input.online) return 'offline';
  return input.channelAvailable ? undefined : 'no-channel';
}

export function agentManagementBlockMessage(
  block: AgentManagementBlock,
  names: { machine: string; owner?: string | null },
  t: TFunction
): string {
  const { machine, owner } = names;
  switch (block) {
    case 'not-owner':
      return owner
        ? t('settings.agent.machineOwned.notOwner', {
            machine,
            owner,
            defaultValue:
              'Only {{owner}} can add or change Agents on {{machine}}. Ask them, or use a machine of your own.',
          })
        : t('settings.agent.machineOwned.notOwnerUnknown', {
            machine,
            defaultValue:
              'Only the owner of {{machine}} can add or change its Agents. Ask them, or use a machine of your own.',
          });
    case 'outdated':
      return t('settings.agent.machineOwned.outdated', {
        machine,
        command: 'lody upgrade',
        defaultValue:
          'Update Lody on {{machine}} to manage its Agents. Run “{{command}}” there, or update the desktop app.',
      });
    case 'offline':
      return t('settings.agent.machineOwned.offline', {
        machine,
        command: 'lody daemon start',
        defaultValue:
          '{{machine}} is offline. Its Agents are stored there, so it must be online to change them. Turn it on, or run “{{command}}” there.',
      });
    case 'no-channel':
      return workspaceFeatureUnavailableMessage('rpc', t);
  }
}

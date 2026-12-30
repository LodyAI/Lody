import { defineConnectorSetupKit } from '../../../setup-kit';
import { createChannelPolicySetupStep } from '../../shared/channel-policy-step';
import skillMarkdown from './skill.md?raw';
import portalCard from './cards/01-portal.genui?raw';
import pairingCard from './cards/02-pairing.genui?raw';

export const feishuSetupKit = defineConnectorSetupKit('feishu', {
  skillMarkdown,
  steps: [
    {
      id: 'portal',
      title: 'Create Feishu / Lark App & Credentials',
      summary:
        'Guide Feishu/Lark console setup with copyable scopes and events, then launch the secure credential dialog.',
      genuiTemplate: portalCard,
    },
    {
      id: 'pairing',
      title: 'Finish Long Connection & Pair Owner',
      summary:
        'Confirm Long Connection and published app version, show live WebSocket status, and launch 6-digit pairing approval.',
      genuiTemplate: pairingCard,
    },
    createChannelPolicySetupStep('Feishu'),
  ],
});

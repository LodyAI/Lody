import { defineConnectorSetupKit } from '../../../setup-kit';
import { createChannelPolicySetupStep } from '../../shared/channel-policy-step';
import skillMarkdown from './skill.md?raw';
import portalCard from './cards/01-portal.genui?raw';
import inviteCard from './cards/02-invite.genui?raw';

export const discordSetupKit = defineConnectorSetupKit('discord', {
  skillMarkdown,
  steps: [
    {
      id: 'portal',
      title: 'Create Discord Bot & Token',
      summary:
        'Walk through Discord Developer Portal setup and launch the secure Bot Token credential dialog.',
      genuiTemplate: portalCard,
    },
    {
      id: 'invite',
      title: 'Invite Bot to Server & Pair Owner',
      summary:
        'Build a 1-click OAuth2 server invite URL from remoteBotId and launch the 6-digit pairing approval dialog.',
      genuiTemplate: inviteCard,
    },
    createChannelPolicySetupStep('Discord'),
  ],
});

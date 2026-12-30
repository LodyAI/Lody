import { defineConnectorSetupKit } from '../../../setup-kit';
import skillMarkdown from './skill.md?raw';
import authCard from './cards/01-auth.genui?raw';
import triggerCard from './cards/02-trigger.genui?raw';

export const githubSetupKit = defineConnectorSetupKit('github', {
  skillMarkdown,
  steps: [
    {
      id: 'auth',
      title: 'Connect GitHub Authentication',
      summary:
        'Guide GitHub authentication via local gh CLI or Lody Settings and re-check live auth status.',
      genuiTemplate: authCard,
    },
    {
      id: 'trigger',
      title: 'Configure GitHub Trigger',
      summary:
        'Pick repositories, events, labels, bot filtering, and policy mode to propose a GitHub trigger.',
      genuiTemplate: triggerCard,
    },
  ],
});

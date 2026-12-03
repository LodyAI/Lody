import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import machine from './machine';

export const sorbet = {
  machine,
  manifest: {
    id: 'sorbet-workflow',
    version: '0.1.0',
    title: 'Sorbet Super Assistant',
    description:
      'Internal Sorbet roles and skills with an opt-in completed-turn verifier using the managed Pi provider.',
    skills: ['sorbet-planner', 'sorbet-verifier'],
    agentRoles: [
      {
        id: 'sorbet-architect',
        name: 'Sorbet Architect',
        emoji: '🍨',
        promptPath: './roles/sorbet-architect.md',
        skills: ['sorbet-planner', 'sorbet-verifier'],
        defaultProvider: 'plugin:sorbet-workflow:sorbet-acp',
      },
      {
        id: 'sorbet-verifier',
        name: 'Sorbet Verifier',
        emoji: '✅',
        promptPath: './roles/sorbet-verifier.md',
        skills: ['sorbet-verifier'],
        defaultProvider: 'plugin:sorbet-workflow:sorbet-acp',
      },
    ],
    acpProviders: [
      {
        id: 'sorbet-acp',
        title: 'Sorbet Harness',
        managedAgent: 'pi',
      },
    ],
    config: {
      autoVerify: {
        type: 'boolean',
        scope: 'both',
        label: 'Auto-spawn verifier after Architect turn',
        default: true,
      },
    },
    onboarding: {
      title: 'Connect Sorbet Super Assistant',
      summary: 'Choose whether completed Architect turns start a verifier session.',
      fields: ['autoVerify'],
    },
    permissions: ['sessions.write', 'workflow.autonomous'],
  } satisfies PluginManifest,
  skills: {
    'sorbet-planner':
      '---\nname: sorbet-planner\ndescription: Describe the scope and acceptance criteria of an architecture change.\n---\n\nIdentify the affected caller and describe how the caller can observe the change.\n',
    'sorbet-verifier':
      '---\nname: sorbet-verifier\ndescription: Evaluate a completed architecture change against its acceptance criteria.\n---\n\nFor each criterion, distinguish an observed outcome from an unverified claim.\n',
  },
  roles: {
    'sorbet-verifier':
      'You are the Sorbet Verifier. Compare the completed Architect turn with the requested outcome and distinguish evidence from assumptions.\n',
    'sorbet-architect':
      'You are the Sorbet Architect. Describe the requested change, its constraints, and the observable result.\n',
  },
};

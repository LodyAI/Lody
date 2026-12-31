import type { MachinePluginDefinition } from '@lody/plugin-sdk/machine';
import type { PluginManifest } from '@lody/shared/plugins/manifest-schema';
import { FEEDBACK_TRIAGE_SKILL_MARKDOWN, feedbackTriageMachine } from './feedback-triage/machine';
import { instaboxMachine } from './instabox/machine';

export interface InternalExtension {
  machine: MachinePluginDefinition;
  manifest: PluginManifest;
  skills: Readonly<Record<string, string>>;
  roles: Readonly<Record<string, string>>;
}

/**
 * Extensions shipped with Lody. A definition here is the only thing that can
 * register machine behavior: catalog rows, configuration and RPC input never
 * authorize loading code (`apps/cli/src/plugins/AGENTS.md`).
 */
export const internalExtensions = new Map<string, InternalExtension>([
  [
    'instabox',
    {
      machine: instaboxMachine,
      skills: {},
      roles: {},
      manifest: {
        id: 'instabox',
        version: '0.1.2',
        title: 'InstaBox sandboxes',
        author: '@wibus',
        stage: 'internal',
        description:
          'Runs Sessions in an InstaBox cloud sandbox: creates the box, wakes it before a message reaches it, and lets it suspend when idle.',
        machine: 'internal',
        config: {
          apiKey: {
            type: 'secret',
            label: 'InstaBox API key',
            description: 'A key (ibk_...) with the machines:read and machines:write scopes.',
            required: true,
          },
          registrationToken: {
            type: 'secret',
            label: 'Machine pairing token',
            description:
              'Optional override. Leave empty to issue a fresh pairing token automatically when creating or connecting a sandbox.',
          },
          templateId: {
            type: 'string',
            scope: 'machine',
            label: 'Template',
            default: 'agent-browser',
          },
          autoSuspendSeconds: {
            type: 'number',
            scope: 'machine',
            label: 'Suspend when idle (seconds)',
            description: 'InstaBox pauses the sandbox itself after this much inactivity.',
            default: 1800,
            min: 300,
            max: 1800,
            step: 60,
          },
          deleteAfterHours: {
            type: 'number',
            scope: 'machine',
            label: 'Delete the sandbox after (hours)',
            description:
              'InstaBox deletes it by itself once this passes, so a sandbox cannot outlive the desktop that created it.',
            default: 12,
            min: 1,
            max: 24,
            step: 1,
          },
          bootstrapCommand: {
            type: 'string',
            scope: 'machine',
            label: 'Bootstrap command',
            description:
              'Runs once in a new sandbox. Empty installs the Lody daemon with the pairing token above.',
          },
          daemonStartCommand: {
            type: 'string',
            scope: 'machine',
            label: 'Daemon start command',
            description:
              'Runs after a wake that could not preserve the paused programs. Empty starts lody daemon in the background.',
          },
        },
      },
    },
  ],
  [
    'feedback-triage',
    {
      machine: feedbackTriageMachine,
      skills: {
        'feedback-triage': FEEDBACK_TRIAGE_SKILL_MARKDOWN,
      },
      roles: {},
      manifest: {
        id: 'feedback-triage',
        version: '0.1.0',
        title: 'Feedback Triage',
        author: { name: 'Lody', official: true },
        stage: 'internal',
        description:
          'Swipeable triage deck for Agent-analyzed GitHub issues, pull requests, and Lody MCP feedback, with injected MCP card tools and customizable Agent actions.',
        permissions: ['sessions.write'],
        machine: 'internal',
        skills: ['feedback-triage'],
      },
    },
  ],
]);

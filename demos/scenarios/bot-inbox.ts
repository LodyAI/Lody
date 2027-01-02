import type { DemoScenario } from '../schema.ts';

export const botInboxScenario: DemoScenario = {
  id: 'bot-inbox',
  name: 'Bot Inbox & Inline Questions',
  description:
    'Demonstrate Bot Inbox triage, snooze/hold lifecycle, domain cards, message replacement, and persistent inline questions.',
  enableBotMode: true,
  primaryMachineName: 'MacBook Pro',
  initialPath: 'bot:primary',
  defaultStreamDelayMs: 24,
  seedBotInbox: true,
  repos: [
    {
      id: 'checkout-service',
      name: 'checkout-service',
      files: {
        'src/retry.ts': `export function computeRetryDelayMs(attempt: number): number {
  const base = 250 * Math.pow(2, Math.min(attempt, 5));
  return Math.min(base, 8000);
}
`,
        'src/retry.test.ts': `import { test } from 'node:test';
import { strictEqual } from 'node:assert/strict';
import { computeRetryDelayMs } from './retry.ts';

test('caps exponential backoff at 8s', () => {
  strictEqual(computeRetryDelayMs(0), 250);
  strictEqual(computeRetryDelayMs(10), 8000);
});
`,
      },
    },
  ],
  agents: [
    {
      id: 'e2e-bot',
      name: 'Lody Bot',
      description: 'Scripted Bot agent for local Bot Inbox demos',
      rules: [],
      fallback: {
        type: 'reply',
        text: 'Got it — updating the rollout plan now.',
      },
    },
  ],
  sessions: [
    {
      key: 'recent-refactor',
      title: 'Fix payment webhook idempotency',
      agentId: 'e2e-bot',
      repoId: 'checkout-service',
      mode: 'fast',
      createdAtOffsetHours: 3,
      turns: [
        {
          user: 'Add an idempotency key check before capturing the charge.',
          reply: 'Added the idempotency guard on `webhook_event_id` and covered duplicate deliveries.',
        },
      ],
    },
  ],
};

import type { DemoScenario } from '../schema.ts';

const title = 'Missing build notifications';
const diagnosis =
  'Older phones send both alerts without an ID. In `inbox.mjs`, the second alert replaces the first because both use the same map key.';

export const switchAgentsScenario: DemoScenario = {
  id: 'switch-agents',
  name: 'Switch agents in one conversation',
  description: 'Keep an inbox bug in the same session across Claude Code, Antigravity, and Codex.',
  primaryMachineName: 'MacBook Pro',
  initialPath: 'session:notifications',
  defaultStreamDelayMs: 36,
  repos: [
    {
      id: 'build-alerts',
      name: 'build-alerts',
      files: {
        'inbox.mjs': `export function inbox(events) {
  return Array.from(new Map(events.map(e => [e.id, e])).values())
}
`,
      },
    },
  ],
  agents: [
    {
      id: 'demo-claude',
      name: 'Claude Code',
      description: 'Trace the missing notification',
      rules: [],
      fallback: { type: 'reply', text: diagnosis },
    },
    {
      id: 'demo-antigravity',
      name: 'Antigravity',
      description: 'Reproduce the bug',
      rules: [],
      fallback: {
        type: 'write-diff',
        files: [
          {
            path: 'inbox.test.mjs',
            content: `import { test } from 'node:test'
import { deepStrictEqual } from 'node:assert/strict'
import { inbox } from './inbox.mjs'

test('older phones keep both notifications', () => {
  const events = [{ body: 'Build finished' }, { body: 'Build finished' }]
  deepStrictEqual(inbox(events), events)
})

test('a retry appears once', () => {
  const event = { id: 'a', body: 'Build finished' }
  deepStrictEqual(inbox([event, event]), [event])
})
`,
          },
        ],
        reply:
          'Reproduced in `inbox.test.mjs`. Two alerts went in, but only one came back. The retry test still passes.',
      },
    },
    {
      id: 'demo-codex',
      name: 'Codex',
      description: 'Fix the inbox and preserve retry handling',
      rules: [],
      fallback: {
        type: 'write-diff',
        files: [
          {
            path: 'inbox.mjs',
            content: `export function inbox(events) {
  return Array.from(new Map(events.map(e => [e.id ?? Symbol(), e])).values())
}
`,
          },
        ],
        reply:
          'Both tests pass. Alerts without an ID now get unique keys. Retries with the same ID still appear once.',
      },
    },
  ],
  sessions: [
    {
      key: 'notifications',
      title,
      agentId: 'demo-claude',
      repoId: 'build-alerts',
      mode: 'live',
      turns: [
        {
          user: 'Two builds finished, but my phone only shows one alert. Why?',
          reply: diagnosis,
        },
      ],
    },
  ],
};

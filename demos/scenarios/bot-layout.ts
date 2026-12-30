import type { DemoScenario } from '../schema.ts';
import { standardWorkspaceScenario } from './standard-workspace.ts';

/**
 * Nightly Bot + Navigation Rail mock workspace for live layout & UI iteration.
 * Reuses the standard engineering workspace (sessions, archived sessions, Today,
 * Schedules, repos, agents) and adds Primary + Specialist + Team Bots with
 * hosted child conversations and Task Board items.
 */
export const botLayoutScenario: DemoScenario = {
  ...standardWorkspaceScenario,
  id: 'bot-layout',
  name: 'Relay Nightly Bot Layout Demo',
  description:
    'Mock workspace with Bot mode enabled, primary/specialist/team Bots, hosted tasks, sessions, Today, Pull Requests, Schedules, and Archive.',
  enableBotMode: true,
  initialPath: 'bot:atlas',
  agents: [
    ...standardWorkspaceScenario.agents,
    {
      id: 'e2e-demo-bot',
      name: 'Lody Agent (Demo)',
      description: 'Mock Lody Agent backing Demo Bots',
      defaultGeneratedTitle: 'Bot coordinator task',
      rules: [],
      fallback: {
        type: 'reply',
        text: 'Got it — I checked the active work items and updated the task board.',
      },
    },
  ],
  bots: [
    {
      key: 'atlas',
      kind: 'primary',
      visibility: 'workspace',
      name: 'Atlas',
      description: 'Personal engineering coordinator tracking auth, billing, and release work.',
      agentId: 'e2e-demo-bot',
      turns: [
        {
          authorId: 'local:hannah-cho',
          authorName: 'Hannah Cho',
          user: 'Can you keep an eye on the auth 401 refresh fix and the v2.4.0 rollout checklist while I review iOS build 412?',
          reply:
            'On it. I spun up focused tasks for both tracks and will ping you once tests pass or if anything needs your sign-off:\n\n- **Auth refresh race**: reproducing the 3-widget parallel 401 retry burst in `relay-web`.\n- **v2.4.0 rollout notes**: collecting merged PRs and rollback thresholds across web, api, and ios.',
        },
        {
          authorId: 'local:hannah-cho',
          authorName: 'Hannah Cho',
          user: 'Any update on the Stripe webhook idempotency review?',
          reply:
            'Ben’s `event.id` deduplication patch is ready for review — all 14 webhook unit tests pass. I parked it under **Needs your review** in the task board.',
        },
      ],
      workItems: [
        {
          id: 'wi-auth-refresh-audit',
          title: 'Verify auth single-flight refresh lock under burst 401s',
          stage: 'review',
          summary: 'Added 30s expiry leeway and single-flight promise coalescing in relay-web.',
          pendingAction: 'Ready for your final sign-off before merging #418',
          childSessions: [
            {
              key: 'bot-child-auth-audit',
              title: 'Auth 401 burst stress test',
              repoId: 'relay-web',
              agentId: 'demo-claude',
              createdAtOffsetHours: 0.4,
              turns: [
                {
                  user: 'Run a stress test simulating 10 parallel 401 responses right at token expiry.',
                  reply:
                    'Ran 10 concurrent 401 retries against `refreshAccessToken()`: exactly 1 `/api/auth/refresh` call fired and all 10 callers resolved with the fresh token.',
                },
              ],
            },
          ],
        },
        {
          id: 'wi-v24-release-notes',
          title: 'Draft v2.4.0 release notes & rollback thresholds',
          stage: 'working',
          summary: 'Collecting merged PRs across relay-web, relay-api, and relay-ios.',
          progressNote: 'Scanning 18 commits since v2.3.9…',
          childSessions: [
            {
              key: 'bot-child-release-notes',
              title: 'Draft v2.4.0 release notes',
              repoId: 'relay-api',
              agentId: 'demo-gemini',
              createdAtOffsetHours: 0.8,
              turns: [
                {
                  user: 'Summarize user-facing changes and rollback thresholds for v2.4.0.',
                  reply:
                    'Drafted the release changelog covering auth refresh hardening, Stripe webhook dedupe, and iOS sync pill recovery.',
                },
              ],
            },
          ],
        },
        {
          id: 'wi-stale-flags-cleanup',
          title: 'Audit stale feature flags before Q1 freeze',
          stage: 'done',
          summary: 'Removed 4 retired flags from relay-web config.',
        },
      ],
    },
    {
      key: 'release-bot',
      kind: 'specialist',
      visibility: 'private',
      name: 'Release Bot',
      description: 'Automates nightly cut checklists, changelog drafts, and CI shard balance.',
      agentId: 'e2e-demo-bot',
      turns: [
        {
          authorId: 'local:hannah-cho',
          authorName: 'Hannah Cho',
          user: 'Check if tonight’s nightly branch is green.',
          reply:
            'Nightly build `v2.4.0-nightly.14` is green across macOS arm64, Windows x64, and Linux AppImage.',
        },
      ],
      workItems: [
        {
          id: 'wi-nightly-shard-balance',
          title: 'Rebalance CI shard 2 integration suites',
          stage: 'working',
          progressNote: 'Measuring test durations from the last 10 runs',
        },
      ],
    },
    {
      key: 'triage-bot',
      kind: 'specialist',
      visibility: 'workspace',
      name: 'Triage Bot',
      description: 'Shared team specialist for incoming GitHub issues and staging alerts.',
      agentId: 'e2e-demo-bot',
      ownerUserId: 'local:ben-okafor',
      turns: [
        {
          authorId: 'local:ben-okafor',
          authorName: 'Ben Okafor',
          user: 'Summarize today’s EU PgBouncer alerts.',
          reply:
            'Two brief idle-connection spikes in `eu-central-1` around 04:10 UTC; zero failed customer queries.',
        },
      ],
    },
  ],
};

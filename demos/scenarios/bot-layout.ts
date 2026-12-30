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
          id: 'wi-ios-offline-replay',
          title: 'Replay offline edits on iOS 18',
          stage: 'proposed',
          updatedMinutesAgo: 3,
          summary:
            'Run the reconnect test on build 412 with 50 queued edits. Compare the replay log with the server revision after switching from Wi-Fi to LTE.',
          pendingAction:
            'Use the staging simulator for about 12 minutes. No production data is involved.',
        },
        {
          id: 'wi-canary-threshold',
          title: 'Choose a rollback threshold for v2.4',
          stage: 'blocked',
          updatedMinutesAgo: 16,
          summary:
            'EU canary latency peaked at 460 ms during the last deploy. The current alert threshold is 450 ms.',
          pendingAction: 'Keep 450 ms or raise it to 500 ms for the first 15 minutes?',
        },
        {
          id: 'wi-auth-refresh-audit',
          title: 'Verify parallel 401 retries · #418',
          stage: 'review',
          updatedMinutesAgo: 22,
          summary:
            'All 10 requests recovered with one token refresh. The expiry boundary and failed refresh cases passed too.',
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
          title: 'Draft the v2.4 release notes',
          stage: 'working',
          updatedMinutesAgo: 2,
          progressNote: 'Grouped 13 of 18 changes. Checking the iOS sync fixes against build 412.',
        },
        {
          id: 'wi-shard-2',
          title: 'Investigate the slow Linux CI shard',
          stage: 'working',
          updatedMinutesAgo: 8,
          progressNote:
            'Comparing the last ten CI runs. The checkout suite accounts for six of the nine extra minutes.',
        },
        {
          id: 'wi-sync-memory',
          title: 'Profile memory during a 10k-note import',
          stage: 'working',
          updatedMinutesAgo: 27,
          progressNote: 'Two of three runs complete. Peak memory is down from 840 MB to 590 MB.',
        },
        {
          id: 'wi-billing-dedup',
          title: 'Review Stripe webhook deduplication',
          stage: 'review',
          updatedMinutesAgo: 6,
          summary:
            'All 14 billing tests passed. Replaying the invoice event twice now creates one receipt and sends one email.',
          childSessions: [
            {
              key: 'bot-child-stripe-replay',
              title: 'Replay duplicate invoice events',
              repoId: 'relay-api',
              agentId: 'demo-gemini',
              createdAtOffsetHours: 0.6,
              turns: [
                {
                  user: 'Replay the same invoice twice in the billing sandbox.',
                  reply:
                    'Two deliveries, one database row. The retry returned 200 without sending a second receipt.',
                },
              ],
            },
            {
              key: 'bot-child-stripe-receipt',
              title: 'Check the invoice timeline in Relay Web',
              repoId: 'relay-web',
              agentId: 'demo-claude',
              createdAtOffsetHours: 0.3,
              turns: [
                {
                  user: 'Check the billing page after the webhook retry.',
                  reply:
                    'The invoice timeline has one paid event and the receipt link opens correctly.',
                },
              ],
            },
          ],
        },
        {
          id: 'wi-eu-alerts',
          title: 'Summarize EU connection spikes',
          stage: 'review',
          updatedMinutesAgo: 83,
          summary:
            'Two short spikes at 04:10 and 04:18 UTC matched the analytics backfill. No customer queries failed.',
        },
        {
          id: 'wi-checksums',
          title: 'Verify desktop download checksums',
          stage: 'done',
          updatedMinutesAgo: 144,
          summary: 'The macOS, Windows and Linux artifacts match the release manifest.',
        },
        {
          id: 'wi-ios-sync',
          title: 'Retest the iOS sync indicator',
          stage: 'done',
          updatedMinutesAgo: 245,
          summary: 'The offline indicator clears on reconnect in all five test runs.',
        },
        {
          updatedMinutesAgo: 380,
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

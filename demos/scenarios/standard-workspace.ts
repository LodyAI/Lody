import type { DemoScenario, DemoSessionSpec, DemoTodayEntry } from '../schema.ts';
import { BATCH_1_SESSIONS } from './data/batch-1.ts';
import { BATCH_2_SESSIONS } from './data/batch-2.ts';
import { BATCH_3_SESSIONS } from './data/batch-3.ts';
import { BATCH_4_SESSIONS } from './data/batch-4.ts';
import { BATCH_5_SESSIONS } from './data/batch-5.ts';

/**
 * Interleaves active sessions across domains (web, api, ios, infra) and assigns
 * irregular workday burst timestamps with overnight gaps so the sidebar never
 * shows 20-item topic blocks or mechanical 3-hour spacing.
 */
function buildInterleavedSessions(): DemoSessionSpec[] {
  const activeBuckets = [BATCH_1_SESSIONS, BATCH_2_SESSIONS, BATCH_3_SESSIONS, BATCH_4_SESSIONS];
  const interleaved: DemoSessionSpec[] = [];
  const maxLen = Math.max(...activeBuckets.map((b) => b.length));

  // Deterministic non-uniform order across buckets so the sidebar mixes repos naturally
  const bucketOrder = [0, 1, 0, 2, 3, 1, 0, 2, 1, 3, 2, 0, 3, 1, 2, 0, 1, 3, 2, 0];
  const cursors = [0, 0, 0, 0];
  for (let step = 0; step < maxLen * activeBuckets.length; step += 1) {
    const preferred = bucketOrder[step % bucketOrder.length]!;
    let picked: DemoSessionSpec | undefined;
    for (let offset = 0; offset < activeBuckets.length; offset += 1) {
      const idx = (preferred + offset) % activeBuckets.length;
      const bucket = activeBuckets[idx]!;
      const c = cursors[idx]!;
      if (c < bucket.length) {
        picked = bucket[c];
        cursors[idx] = c + 1;
        break;
      }
    }
    if (picked) interleaved.push(picked);
  }

  // Realistic workday gap pattern (hours): tight bursts (15-50m), midday breaks (1.5-3h), overnight jumps (11-14h)
  const gapPatternHours = [
    0.35, 0.25, 0.7, 1.4, 0.45, 0.3, 2.1, 0.55, 11.5, 0.4, 0.85, 0.3, 1.8, 0.5, 0.25, 12.8, 0.6,
    0.35, 1.1, 0.4, 2.4, 0.3, 13.2, 0.5, 0.45, 0.9, 1.6, 0.35, 11.8, 0.7, 0.25, 0.5, 2.8, 0.4, 34.5,
  ];

  let elapsedHours = 1.6;
  const timedActive = interleaved.map((session, i) => {
    const gap = gapPatternHours[i % gapPatternHours.length]!;
    elapsedHours += gap;
    return {
      ...session,
      createdAtOffsetHours: Number(elapsedHours.toFixed(2)),
    };
  });

  // Archived sessions spread further back across the previous 2-4 weeks
  let archivedElapsed = elapsedHours + 18;
  const timedArchived = BATCH_5_SESSIONS.map((session, i) => {
    const gap = [4.5, 1.2, 16.0, 2.8, 9.5, 0.9, 22.0, 3.4][i % 8]!;
    archivedElapsed += gap;
    return {
      ...session,
      createdAtOffsetHours: Number(archivedElapsed.toFixed(2)),
    };
  });

  return [...timedActive, ...timedArchived];
}

function buildWeeklyTodayEntries(): DemoTodayEntry[] {
  return [
    {
      dateOffsetDays: 0,
      markdown: `## Tasks
- [x] patch \`src/api/auth.ts\` single-flight refresh lock (#418)
- [ ] double-check Stripe webhook idempotency PR with Ben before 5pm cut
  - still not sure if 7d TTL on \`webhook_events\` is enough for weekend retries, ask Ben
- [ ] test Tessa's iOS build 412 on physical iPhone (flight mode -> wifi toggle)
- [ ] check why \`us-west-runner\` took 9m on shard 2 earlier
- [ ] reply to Rachel's comment on v2.4 rollout thresholds
## Notes
- \`inflightRefresh\` needs \`.finally(() => { inflightRefresh = null })\` or a single 503 wedges every tab until reload
- Owen reminded us to leave EU PgBouncer \`server_idle_timeout\` at 15s until after the PG 16.4 bump
\`\`\`bash
pnpm --filter @relay/web test src/api/auth.test.ts
\`\`\`
- grab dinner before deploy window if CI stays green`,
    },
    {
      dateOffsetDays: -1,
      markdown: `## Auth 401 loop notes
- finally caught the logout bug in staging — 3 dashboard widgets all fire right as the JWT expires
- gateway logs showed 3 \`POST /api/auth/refresh\` calls in 12ms with the exact same refresh token
  - first one rotates the family, next two 401 and wipe localStorage
- [x] wired up single-flight promise + 30s leeway in \`getCachedToken()\`
- [ ] write a regression test for 503 -> retry -> 200
- [ ] ping Ben about \`invoice.paid\` arriving before \`customer.subscription.updated\` (#415)
## Misc
- safari Cmd+K focus still feels slightly jumpy when a toast is open, look at it after v2.4`,
    },
    {
      dateOffsetDays: -2,
      markdown: `## Sidebar perf
- [x] traced the 120-session scroll stutter — presence selector was returning a new Set on every tick
- [x] memoized row selectors + stopped remounting date headers on scroll
- [ ] check markdown table lag on that huge billing export thread (Samir said it freezes for half a second)
- [ ] review Owen's PR #409 (SIGTERM socket cleanup)`,
    },
    {
      dateOffsetDays: -3,
      markdown: `## Mobile sync + deep links
- [x] paired with Tessa on \`OfflineQueue.swift\` — \`reachabilityChanged\` was racing the final ACK and flipping the pill back to \`Retrying\`
- [x] added \`syncEpoch\` guard + deep link unit tests for encoded workspace slugs
- [ ] still seeing a tiny 8-12dp clip on Pixel 9 gesture nav bar when keyboard animates, Tessa is testing \`WindowInsetsAnimationCompat\`
- [ ] check if HEIC share sheet conversion needs a size cap for 48MP photos`,
    },
    {
      dateOffsetDays: -4,
      markdown: `## SQLite / API cleanup
- [x] checked why local WAL file hit ~40MB during big imports -> bumped \`wal_autocheckpoint=1000\` + passive checkpoint after batch writes
- [x] added weak ETag on workspace catalog endpoint so background polling returns 304
- [ ] check why eu pgbouncer dropped idle conns overnight — ask Ben?
\`\`\`sql
PRAGMA journal_mode = WAL;
PRAGMA wal_autocheckpoint = 1000;
PRAGMA busy_timeout = 5000;
\`\`\`
- [ ] clean up stale \`relay-staging-old\` KV namespace`,
    },
    {
      dateOffsetDays: -5,
      markdown: `## Random notes
- long design chat with Tessa and Ben on moving machine online status off \`lastSeen\` DB writes to ephemeral heartbeats
  - 30s heartbeat / 90s TTL seems fine, main thing is not showing "offline" when our own websocket is reconnecting
- [x] ran Samir's 200-turn load script locally, no \`SQLITE_BUSY\` errors after the busy_timeout bump
- [ ] look at Q4 onboarding drop-off sheet Rachel shared (folder picker step is still rough on macOS)`,
    },
    {
      dateOffsetDays: -6,
      markdown: `## v2.4 kickoff
- [x] cut milestone list with Rachel: auth refresh fix, stripe webhook dedupe, sidebar scroll perf, mobile offline pill
- [x] got \`gpu-build-01\` and \`mac-studio-ci\` hooked up with Owen
- [ ] push inline diff hunk folding to stretch goal if auth takes longer than expected
- [ ] check windows named pipe timeout report from support ticket #1842`,
    },
  ];
}

export const standardWorkspaceScenario: DemoScenario = {
  id: 'standard',
  name: 'Relay Engineering Workspace',
  description:
    'Realistic pure-English engineering workspace with 6 team members, 4 machines, 5 coding agents, 3 repos, 103 varied sessions, 7 days of working daily notes, and schedules.',
  teamMembers: [
    { id: 'local:hannah-cho', name: 'Hannah Cho', role: 'Staff Frontend Engineer' },
    { id: 'local:ben-okafor', name: 'Ben Okafor', role: 'Principal Backend Engineer' },
    { id: 'local:tessa-lindqvist', name: 'Tessa Lindqvist', role: 'iOS & Sync Lead' },
    { id: 'local:owen-kowalski', name: 'Owen Kowalski', role: 'Infrastructure & SRE' },
    { id: 'local:rachel-morales', name: 'Rachel Morales', role: 'Engineering Manager' },
    { id: 'local:samir-patel', name: 'Samir Patel', role: 'Developer Experience Engineer' },
  ],
  primaryMachineName: 'hannah-mbp',
  extraMachines: [
    {
      id: 'demo-gpu-build-01',
      name: 'gpu-build-01',
      os: 'linux',
      cliVersion: '0.113.1',
      hostType: 'user',
    },
    {
      id: 'demo-us-west-runner',
      name: 'us-west-runner',
      os: 'linux',
      cliVersion: '0.113.1',
      hostType: 'cloud',
    },
    {
      id: 'demo-mac-studio-ci',
      name: 'mac-studio-ci',
      os: 'darwin',
      cliVersion: '0.113.1',
      hostType: 'user',
    },
  ],
  initialPath: 'session:auth-refresh',
  skipOnboarding: true,
  defaultStreamDelayMs: 16,

  repos: [
    {
      id: 'relay-web',
      name: 'relay-web',
      defaultBranch: 'main',
      files: {
        'package.json': `${JSON.stringify(
          {
            name: '@relay/web',
            version: '2.4.0',
            private: true,
            scripts: {
              dev: 'vite',
              build: 'tsc && vite build',
              test: 'vitest run',
            },
          },
          null,
          2
        )}\n`,
        'README.md': `# Relay Web\n\nWeb dashboard for Relay Cloud.\n\n## Development\n\n\`\`\`bash\npnpm dev\npnpm test\n\`\`\`\n`,
        'src/api/auth.ts': `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

let cachedToken: SessionToken | null = null;

export function getCachedToken(): SessionToken | null {
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  const res = await fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  if (!res.ok) {
    throw new Error(\`Token refresh failed (\${res.status})\`);
  }
  const next = (await res.json()) as SessionToken;
  cachedToken = next;
  return next;
}
`,
        'src/components/SearchBar.tsx': `import React from 'react';

export function SearchBar({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <input
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Search threads, repos, or notes..."
    />
  );
}
`,
      },
      commits: [
        {
          message: 'feat(search): add keyboard shortcut hint to SearchBar',
          files: {
            'src/components/SearchBar.tsx': `import React from 'react';

export function SearchBar({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <input
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Search threads, repos, or notes... (Cmd+K)"
    />
  );
}
`,
          },
        },
      ],
    },
    {
      id: 'relay-api',
      name: 'relay-api',
      defaultBranch: 'main',
      files: {
        'package.json': `${JSON.stringify(
          {
            name: '@relay/api',
            version: '2.4.0',
            private: true,
            scripts: {
              dev: 'tsx watch src/server.ts',
              test: 'vitest run',
            },
          },
          null,
          2
        )}\n`,
        'src/routes/billing.ts': `export type WebhookEvent = {
  id: string;
  type: 'invoice.paid' | 'invoice.payment_failed';
  attempt: number;
};

export async function handleBillingWebhook(event: WebhookEvent): Promise<{ ok: boolean }> {
  if (event.attempt > 5) {
    return { ok: false };
  }
  return { ok: true };
}
`,
      },
    },
    {
      id: 'relay-ios',
      name: 'relay-ios',
      defaultBranch: 'main',
      files: {
        'README.md': `# Relay iOS\n\nNative SwiftUI companion client for Relay Cloud.\n`,
        'Sources/Sync/OfflineQueue.swift': `import Foundation

public enum SyncPillState: Equatable {
  case synced
  case queued(Int)
  case retrying
}

public final class OfflineQueueState {
  public private(set) var pill: SyncPillState = .synced

  public func markRetrying() {
    pill = .retrying
  }

  public func markSynced() {
    pill = .synced
  }
}
`,
      },
    },
  ],

  agents: [
    {
      id: 'demo-claude',
      name: 'Claude Code',
      description: 'Anthropic Claude Code agent',
      defaultGeneratedTitle:
        'Fix concurrent 401 token refresh race condition in relay-web auth client',
      rules: [
        {
          match: '/permission|test|approve/i',
          action: {
            type: 'permission',
            title: 'Run `pnpm test` in relay-web',
            kind: 'execute',
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
            onAllowReply:
              'Ran `pnpm test src/api/auth.test.ts` — 14 passed, 0 failed:\n\n- `coalesces concurrent refreshAccessToken calls`\n- `clears inflight promise after a 503 rejection`\n- `evicts cached token inside the 30s expiry leeway`',
            onRejectReply:
              'Skipped running tests — you can run `pnpm test` locally whenever you are ready.',
          },
        },
        {
          match: '/diff|edit|fix|patch|apply/i',
          action: {
            type: 'write-diff',
            files: [
              {
                path: 'src/api/auth.ts',
                content: `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

const REFRESH_LEEWAY_MS = 30_000;

let cachedToken: SessionToken | null = null;
let inflightRefresh: Promise<SessionToken> | null = null;

export function getCachedToken(nowMs = Date.now()): SessionToken | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAtMs - nowMs <= REFRESH_LEEWAY_MS) return null;
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(\`Token refresh failed (\${res.status})\`);
    }
    const next = (await res.json()) as SessionToken;
    cachedToken = next;
    return next;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}
`,
              },
            ],
            reply:
              'Patched `src/api/auth.ts` with `inflightRefresh` single-flight coalescing and a 30s expiry leeway check in `getCachedToken()`. Let me know if you want me to run `pnpm test`.',
          },
        },
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Looked through `src/api/auth.ts` — there are two things causing the 401 logout loop:\n\n1. `refreshAccessToken()` doesn’t deduplicate concurrent calls, so parallel 401 retries race on the same rotating refresh token.\n2. `getCachedToken()` returns tokens right up to `expiresAtMs` with no leeway.\n\nWant me to patch `src/api/auth.ts` directly, or run the test suite first?',
          },
        },
        {
          turn: 2,
          action: {
            type: 'write-diff',
            files: [
              {
                path: 'src/api/auth.ts',
                content: `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

const REFRESH_LEEWAY_MS = 30_000;

let cachedToken: SessionToken | null = null;
let inflightRefresh: Promise<SessionToken> | null = null;

export function getCachedToken(nowMs = Date.now()): SessionToken | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAtMs - nowMs <= REFRESH_LEEWAY_MS) return null;
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(\`Token refresh failed (\${res.status})\`);
    }
    const next = (await res.json()) as SessionToken;
    cachedToken = next;
    return next;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}
`,
              },
            ],
            reply:
              'Updated `src/api/auth.ts` with the single-flight lock and 30s expiry leeway. Ready to run the test suite whenever you want.',
          },
        },
        {
          turn: 3,
          action: {
            type: 'permission',
            title: 'Run `pnpm test` in relay-web',
            kind: 'execute',
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
            onAllowReply: 'All 14 tests in `src/api/auth.test.ts` passed. Branch is clean.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Got it — workspace looks clean. Say `fix` to patch `src/api/auth.ts` or `test` to trigger a test run.',
      },
    },
    {
      id: 'demo-codex',
      name: 'Codex',
      description: 'OpenAI Codex agent',
      defaultGeneratedTitle:
        'Add Stripe invoice webhook idempotency guard to relay-api billing router',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Checked `src/routes/billing.ts`. `handleBillingWebhook` only checks `event.attempt > 5` and never tracks `event.id`, so retries double-process.\n\nWant me to add an idempotency set and short-circuit duplicates with `200 OK`?',
          },
        },
        {
          turn: 2,
          action: {
            type: 'write-diff',
            files: [
              {
                path: 'src/routes/billing.ts',
                content: `export type WebhookEvent = {
  id: string;
  type: 'invoice.paid' | 'invoice.payment_failed';
  attempt: number;
};

const processedEventIds = new Set<string>();

export async function handleBillingWebhook(
  event: WebhookEvent
): Promise<{ ok: boolean; deduplicated?: boolean }> {
  if (processedEventIds.has(event.id)) {
    return { ok: true, deduplicated: true };
  }
  if (event.attempt > 5) {
    return { ok: false };
  }
  processedEventIds.add(event.id);
  return { ok: true };
}
`,
              },
            ],
            reply:
              'Added `event.id` deduplication to `src/routes/billing.ts` so duplicate Stripe deliveries return `{ ok: true, deduplicated: true }`.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Checked `relay-api` — billing routes compile cleanly.',
      },
    },
    {
      id: 'demo-gemini',
      name: 'Gemini CLI',
      description: 'Google Gemini CLI agent',
      defaultGeneratedTitle: 'Draft v2.4.0 rollout checklist and rollback thresholds',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Pulled together the v2.4.0 rollout checklist across `relay-web`, `relay-api`, and `relay-ios`. Let me know if you want to tighten the rollback thresholds.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Updated the rollout notes.',
      },
    },
    {
      id: 'demo-kimi',
      name: 'Kimi Code',
      description: 'Moonshot Kimi Code agent',
      defaultGeneratedTitle: 'Fix OfflineQueue reachability race in relay-ios SwiftUI toolbar',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Checked `Sources/Sync/OfflineQueue.swift` — adding a monotonic `syncEpoch` prevents late `reachabilityChanged` callbacks from clobbering `.synced`.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Everything in `relay-ios` builds cleanly.',
      },
    },
    {
      id: 'demo-devin',
      name: 'Devin CLI',
      description: 'Devin automation agent',
      defaultGeneratedTitle: 'Rebalance CI test shards and verify nightly release pipeline',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Looked at the last 10 CI runs — shard 2 is taking ~2m longer because the integration suites landed together. I can rebalance the shard weights.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'CI config looks good.',
      },
    },
  ],

  sessions: [
    {
      key: 'auth-refresh',
      title: 'auth 401 refresh race in relay-web',
      agentId: 'demo-claude',
      repoId: 'relay-web',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.25,
      turns: [
        {
          authorId: 'local:hannah-cho',
          authorName: 'Hannah Cho',
          user: "Users are getting randomly logged out right when their token expires if 3 dashboard widgets fire at once. Can you grep for refreshAccessToken and see if we're racing on the refresh call?",
          reply:
            'Found it in `src/api/auth.ts`. Two things are happening together:\n\n1. `refreshAccessToken()` has no single-flight guard, so 3 parallel 401 retries all hit `POST /api/auth/refresh` with the same rotating refresh token. The first succeeds and revokes the old token; the other two get `401 invalid_grant` and wipe local auth.\n2. `getCachedToken()` returns `cachedToken` without checking `expiresAtMs`, so callers keep sending tokens that are 2 seconds from expiring.\n\nIf we keep a module-scoped `inflightRefresh` promise (cleared in `.finally()`) and add a 30s leeway in `getCachedToken()`, both go away.',
        },
        {
          authorId: 'local:ben-okafor',
          authorName: 'Ben Okafor',
          user: "Yeah, gateway logs show 3 refresh hits within 12ms on the same token family. Let's patch `src/api/auth.ts` with the single-flight lock and 30s leeway.",
          writeFiles: [
            {
              path: 'src/api/auth.ts',
              content: `export type SessionToken = {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
};

const REFRESH_LEEWAY_MS = 30_000;

let cachedToken: SessionToken | null = null;
let inflightRefresh: Promise<SessionToken> | null = null;

export function getCachedToken(nowMs = Date.now()): SessionToken | null {
  if (!cachedToken) return null;
  if (cachedToken.expiresAtMs - nowMs <= REFRESH_LEEWAY_MS) return null;
  return cachedToken;
}

export async function refreshAccessToken(refreshToken: string): Promise<SessionToken> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(\`Token refresh failed (\${res.status})\`);
    }
    const next = (await res.json()) as SessionToken;
    cachedToken = next;
    return next;
  })().finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}
`,
            },
          ],
          reply:
            'Updated `src/api/auth.ts` with `inflightRefresh` coalescing and `REFRESH_LEEWAY_MS = 30_000` (with an optional `nowMs` param so tests can inject a fake clock). Want me to run the auth tests next?',
        },
        {
          authorId: 'local:hannah-cho',
          authorName: 'Hannah Cho',
          user: 'Wait — if the first refresh fails with a transient 503, does the next caller retry cleanly or stick on the rejected promise?',
          reply:
            'It retries cleanly. Because `inflightRefresh = null` runs inside `.finally()`, it resets as soon as the promise settles (fulfilled or rejected), so the next caller starts a fresh `/api/auth/refresh` request.',
        },
      ],
    },
    {
      key: 'billing-webhooks',
      title: 'stripe invoice.paid duplicate webhook retries',
      agentId: 'demo-codex',
      repoId: 'relay-api',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.7,
      turns: [
        {
          authorId: 'local:ben-okafor',
          authorName: 'Ben Okafor',
          user: "Stripe retried `invoice.paid` twice during yesterday's EU latency spike and we processed both. Can you check `src/routes/billing.ts` and add an `event.id` dedupe guard?",
          writeFiles: [
            {
              path: 'src/routes/billing.ts',
              content: `export type WebhookEvent = {
  id: string;
  type: 'invoice.paid' | 'invoice.payment_failed';
  attempt: number;
};

const processedEventIds = new Set<string>();

export async function handleBillingWebhook(
  event: WebhookEvent
): Promise<{ ok: boolean; deduplicated?: boolean }> {
  if (processedEventIds.has(event.id)) {
    return { ok: true, deduplicated: true };
  }
  if (event.attempt > 5) {
    return { ok: false };
  }
  processedEventIds.add(event.id);
  return { ok: true };
}
`,
            },
          ],
          reply:
            'Patched `src/routes/billing.ts` to short-circuit duplicate `event.id` deliveries with `{ ok: true, deduplicated: true }` before the attempt check. For production we should back this with the `webhook_events` unique index instead of an in-memory `Set` so it survives restarts across replicas.',
        },
        {
          authorId: 'local:ben-okafor',
          authorName: 'Ben Okafor',
          user: "Agreed, let's keep the in-memory guard in the route test helper and wire the Postgres table in a follow-up migration.",
          reply: 'Sounds good — the route signature is already ready for a backing store swap.',
        },
      ],
    },
    {
      key: 'offline-queue-ios',
      title: 'Fix OfflineQueue reachability race flipping sync pill back to Retrying',
      agentId: 'demo-kimi',
      repoId: 'relay-ios',
      mode: 'live',
      createdAtOffsetHours: 1.15,
      turns: [
        {
          authorId: 'local:tessa-lindqvist',
          authorName: 'Tessa Lindqvist',
          user: 'When I toggle airplane mode off on iOS 18, the top sync pill sometimes gets stuck on `Retrying` even after all queued mutations ACK. Check `Sources/Sync/OfflineQueue.swift`.',
          writeFiles: [
            {
              path: 'Sources/Sync/OfflineQueue.swift',
              content: `import Foundation

public enum SyncPillState: Equatable {
  case synced
  case queued(Int)
  case retrying
}

public final class OfflineQueueState {
  public private(set) var pill: SyncPillState = .synced
  private var syncEpoch: UInt64 = 0

  public func markRetrying() -> UInt64 {
    syncEpoch &+= 1
    pill = .retrying
    return syncEpoch
  }

  public func markSynced(for epoch: UInt64) {
    guard epoch == syncEpoch else { return }
    pill = .synced
  }
}
`,
            },
          ],
          reply:
            '`markRetrying()` and `markSynced()` had no generation guard, so a late `reachabilityChanged` callback could overwrite `.synced` back to `.retrying`. Added a monotonic `syncEpoch` token in `OfflineQueue.swift` so stale callbacks are ignored.',
        },
      ],
    },
    ...buildInterleavedSessions(),
  ],

  today: buildWeeklyTodayEntries(),

  schedules: [
    {
      name: 'Daily PR Triage',
      prompt: 'Summarize open pull requests and highlight any CI failures from overnight runs.',
      cron: '0 9 * * 1-5',
      agentId: 'demo-claude',
      repoId: 'relay-web',
    },
    {
      name: 'Nightly Regression Audit',
      prompt: 'Inspect billing and auth integration test results and flag flaky suites.',
      cron: '0 2 * * *',
      agentId: 'demo-codex',
      repoId: 'relay-api',
    },
    {
      name: 'Weekly Release Digest',
      prompt: 'Compile merged features and fixes across relay-web, relay-api, and relay-ios.',
      cron: '0 10 * * 5',
      agentId: 'demo-devin',
    },
  ],
};

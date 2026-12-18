import type { DemoScenario, DemoTodayEntry } from '../schema.ts';
import { BATCH_1_SESSIONS } from './data/batch-1.ts';
import { BATCH_2_SESSIONS } from './data/batch-2.ts';
import { BATCH_3_SESSIONS } from './data/batch-3.ts';
import { BATCH_4_SESSIONS } from './data/batch-4.ts';
import { BATCH_5_SESSIONS } from './data/batch-5.ts';

function buildWeeklyTodayEntries(): DemoTodayEntry[] {
  return [
    {
      dateOffsetDays: 0,
      markdown: `## Priorities
- [x] Finalize single-flight \`inflightRefresh\` guard and 30s expiry leeway in \`acme-web/src/api/auth.ts\`
- [ ] Pair with Daniel Park on Stripe webhook idempotency PR before the 5pm PT branch cut
  - Confirm \`event.id\` deduplication table TTL (7 days vs 14 days) and index coverage
  - Double-check out-of-order guard when \`invoice.paid\` lands ahead of \`customer.subscription.updated\`
- [ ] Run end-to-end v2.4.0 smoke pass across \`MacBook Pro (Demo)\`, \`linux-gpu-01\`, \`prod-runner-us\`, and \`mac-studio-lab\`
- [ ] Review Elena Rostova's iOS TestFlight build 2.4.0 (412) and Android internal track release notes
## Release Cut Checklist (v2.4.0)
- **Web (\`acme-web\`)**: auth refresh coalescing, virtualized sidebar scroll fix, dark-mode diff gutter contrast (6.1:1)
- **API (\`acme-api\`)**: billing webhook idempotency, weak ETag \`304 Not Modified\` on workspace catalog, EU PgBouncer pool tuning
- **Mobile (\`acme-mobile\`)**: 3-state offline sync pill, Unicode workspace slug deep links, Android IME bottom inset fix
- **Rollback guardrails** (agreed with Marcus Vance):
  - Halt staged desktop rollout if renderer crash rate exceeds \`0.3%\` over any 15-minute window
  - Halt API deploy if \`/api/auth/refresh\` 5xx rate exceeds \`0.5%\` or p99 latency crosses \`450ms\`
## Standup Notes
- **Maya Lin**: Auth client unit tests (14/14) pass with injected fake clock; watching diff viewer scroll anchor edge cases on narrow panes
- **Daniel Park**: PgBouncer \`default_pool_size = 24\` held steady under 2x synthetic billing load with 35% Postgres connection headroom
- **Elena Rostova**: Verified VoiceOver & TalkBack focus order after submitting follow-up turns in chat composer
- **Samir Patel**: Local demo preset cache cuts cold-to-ready launch down to ~3s; CI shard imbalance down to <15s delta
## Scratchpad
\`\`\`ts
// Quick sanity check for single-flight cleanup on transient 503
const pending = refreshAccessToken(token).finally(() => {
  inflightRefresh = null;
});
\`\`\`
- Remember to ping Priya Nair once the signed macOS Sparkle delta verification job finishes on \`mac-studio-lab\``,
    },
    {
      dateOffsetDays: -1,
      markdown: `## Auth Refresh Race Investigation
- [x] Reproduced 401 logout storm locally by firing 3 dashboard widget requests 200ms before token expiry
  - Gateway logs confirmed all 3 requests hit \`POST /api/auth/refresh\` within 12ms using the same rotating refresh token family
  - First request succeeded and rotated the family; requests 2 and 3 received \`401 invalid_grant\` and triggered client sign-out
- [x] Prototyped module-scoped \`inflightRefresh\` coalescing in \`src/api/auth.ts\`
- [x] Added \`REFRESH_LEEWAY_MS = 30_000\` in \`getCachedToken(nowMs = Date.now())\` so expiring tokens refresh proactively
- [ ] Add negative regression test for concurrent refresh rejection recovery (503 followed by 200)
## Billing Webhook Review
- [x] Walkthrough of \`acme-api/src/routes/billing.ts\` with Daniel Park
  - Current handler only checks \`event.attempt > 5\`, so Stripe retries during EU latency spikes double-process \`invoice.paid\`
  - Agreed on composite idempotency key \`(provider, event_id)\` + monotonic \`last_event_created_sec\` per subscription
- [ ] Check dead-letter alert routing in PagerDuty staging channel
## Open Questions
- Should \`getCachedToken()\` emit a telemetry breadcrumb when a token is evicted inside the 30s leeway window, or keep it silent to avoid noise?
- Marcus Vance flagged that EU PgBouncer \`server_idle_timeout\` should stay at \`15s\` until after next week's Postgres minor upgrade`,
    },
    {
      dateOffsetDays: -2,
      markdown: `## Sidebar Virtualization & Transcript Performance
- [x] Profiled sidebar session list with 120 mounted sessions in Chrome DevTools Performance panel
  - Culprit: per-row presence selector rebuilt a fresh \`Set\` on every heartbeat tick, invalidating all 120 rows
  - Hoisted date-bucket headers out of the virtualizer loop and memoized row-level presence equality checks
  - Result: worst-case scroll frame time dropped from **18.4ms -> 3.1ms** (solid 120fps on ProMotion display)
- [x] Benchmarked 500-row GFM Markdown tables inside session transcripts
  - Switched tables over 80 rows to incremental chunked rendering with locked column widths
  - First paint improved **4.2x** with zero Cumulative Layout Shift
- [x] Audited dark-mode diff gutter tokens and bumped line-number contrast to **6.1:1** (passes WCAG AA)
## Code Review Queue
- [x] Reviewed Samir Patel's PR on \`Cmd+K\` command palette Escape focus restoration in Safari
- [ ] Review Maya Lin's inline diff hunk folding PR (\`+20\` / \`Expand all\` with scroll-anchor preservation)`,
    },
    {
      dateOffsetDays: -3,
      markdown: `## Mobile Offline Queue & Deep Links
- [x] Finalized 3-state offline sync pill spec with Elena Rostova: \`Synced\`, \`Queued (N)\`, \`Retrying\`
  - Fixed race in \`OfflineQueue.swift\` where \`reachabilityChanged\` overwrote \`retrying -> synced\` when firing before the final ACK
  - Switched state reconciliation to monotonic \`syncEpoch\` counters
- [x] Added 18 table-driven URL parser unit tests covering percent-encoded Unicode workspace slugs, trailing slashes, and \`focus=\` tree IDs
- [x] Fixed Android soft keyboard inset overlap on Pixel 9 and Galaxy S25 using \`WindowInsetsAnimationCompat\`
  - Pinned composer bottom padding to \`max(ime, navigationBars)\` across gesture and 3-button navigation modes
- [x] Verified \`NavigationSplitView\` \`@SceneStorage\` restoration on iPadOS cold restarts
## Follow-ups
- Check HEIC -> JPEG (0.85 quality) transcoding latency in iOS Share Extension for 12MP camera photos`,
    },
    {
      dateOffsetDays: -4,
      markdown: `## Storage, Caching & Daemon Shutdown Reliability
- [x] Investigated \`roost-history.sqlite3-wal\` growing past 40 MB during large workspace bundle imports
  - Configured \`PRAGMA wal_autocheckpoint = 1000\` and triggered \`PRAGMA wal_checkpoint(PASSIVE)\` after batch commits
  - Peak WAL footprint now stays under **4 MB** even during 100-session imports
- [x] Added weak ETag (\`W/"<workspaceId>-<metaRevision>"\`) + \`304 Not Modified\` support on workspace catalog endpoint
  - Background 30s catalog polling bandwidth dropped by **74%** in staging
- [x] Added structured \`shutdown_phase_ms\` JSON telemetry (\`drain_ms\`, \`flush_ms\`, \`unlink_ms\`) to SIGTERM handler
  - Backed by a 5-second hard shutdown barrier so orphaned Unix sockets are never left behind on macOS/Linux
## SQLite Notes
\`\`\`sql
PRAGMA journal_mode = WAL;
PRAGMA wal_autocheckpoint = 1000;
PRAGMA synchronous = NORMAL;
\`\`\`
- Keep \`busy_timeout = 5000\` aligned across both Node CLI and Rust daemon connections`,
    },
    {
      dateOffsetDays: -5,
      markdown: `## Architecture Review — Ephemeral Presence & Load Benchmarks
- [x] Co-authored ephemeral presence RFC with Elena Rostova and Daniel Park
  - Retired durable \`MachineMeta.lastSeen\` writes to eliminate write amplification across multi-peer workspaces
  - Adopted 3-state liveness (\`online\` / \`offline\` / \`unknown\`) backed by 30s heartbeats and 90s TTL
  - Separating transport sync health from peer absence eliminates false "offline" flashes during brief Wi-Fi handoffs
- [x] Ran Samir Patel's deterministic 200-concurrent-turn synthetic load harness
  - p50 turn dispatch: **11ms** | p95: **28ms** | p99: **41ms**
  - Zero SQLite \`SQLITE_BUSY\` errors under full concurrency
- [x] Reviewed Q4 self-serve onboarding funnel telemetry with Priya Nair
  - Top 3 drop-off points: local repo folder picker permissions (28%), provider API key validation latency (19%), initial capability probe timeout (11%)
  - Scheduled folder-picker permission copy polish for next sprint`,
    },
    {
      dateOffsetDays: -6,
      markdown: `## v2.4 Sprint Kickoff & Build Infrastructure
- [x] Locked v2.4.0 milestone scope across Web, API, Mobile, and Desktop teams
  - Must-haves: auth single-flight refresh, Stripe webhook idempotency, sidebar virtualization, mobile offline queue pill
  - Stretch: inline diff hunk folding, custom cron timezone next-5-runs preview
- [x] Provisioned \`linux-gpu-01\` (Ubuntu 24.04) and \`mac-studio-lab\` (macOS arm64) build nodes with Marcus Vance
  - Verified Sparkle EdDSA signing keys and delta archive verification job on \`mac-studio-lab\`
- [x] Audited nightly changelog generator grouping (\`feat:\`, \`fix:\`, \`perf:\` included; \`chore:\` excluded)
- [ ] Schedule mid-sprint triage on Windows named-pipe connection pooling for multi-window desktop setups`,
    },
  ];
}

export const standardWorkspaceScenario: DemoScenario = {
  id: 'standard',
  name: 'Standard Demo Workspace',
  description:
    'Rich pure-English recording workspace with 6 team members, 4 machines, 5 mock harnesses, 3 fake repos, 103 multi-turn sessions, 7 days of Today notes, and schedules.',
  teamMembers: [
    { id: 'local:maya-lin', name: 'Maya Lin', role: 'Staff Frontend Engineer' },
    { id: 'local:daniel-park', name: 'Daniel Park', role: 'Principal Backend Engineer' },
    { id: 'local:elena-rostova', name: 'Elena Rostova', role: 'Mobile & Sync Lead' },
    { id: 'local:marcus-vance', name: 'Marcus Vance', role: 'Infrastructure & Security Engineer' },
    { id: 'local:priya-nair', name: 'Priya Nair', role: 'Engineering Manager' },
    { id: 'local:samir-patel', name: 'Samir Patel', role: 'Developer Experience Engineer' },
  ],
  primaryMachineName: 'MacBook Pro (Demo)',
  extraMachines: [
    {
      id: 'demo-linux-gpu-01',
      name: 'linux-gpu-01',
      os: 'linux',
      cliVersion: '0.113.1',
      hostType: 'user',
    },
    {
      id: 'demo-prod-runner-us',
      name: 'prod-runner-us',
      os: 'linux',
      cliVersion: '0.113.1',
      hostType: 'cloud',
    },
    {
      id: 'demo-mac-studio-lab',
      name: 'mac-studio-lab',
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
      id: 'acme-web',
      name: 'acme-web',
      defaultBranch: 'main',
      files: {
        'package.json': `${JSON.stringify(
          {
            name: '@acme/web',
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
        'README.md': `# Acme Web\n\nFrontend dashboard for Acme Cloud.\n\n## Development\n\n\`\`\`bash\npnpm dev\npnpm test\n\`\`\`\n`,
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
      placeholder="Search sessions, projects, or notes..."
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
      placeholder="Search sessions, projects, or notes... (Cmd+K)"
    />
  );
}
`,
          },
        },
      ],
    },
    {
      id: 'acme-api',
      name: 'acme-api',
      defaultBranch: 'main',
      files: {
        'package.json': `${JSON.stringify(
          {
            name: '@acme/api',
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
      id: 'acme-mobile',
      name: 'acme-mobile',
      defaultBranch: 'main',
      files: {
        'README.md': `# Acme Mobile\n\nNative iOS & Android companion app for Acme Cloud.\n`,
        'Sources/Sync/OfflineQueue.swift': `import Foundation

public enum SyncPillState: Equatable {
  case synced
  case queued(Int)
  case retrying
}
`,
      },
    },
  ],

  agents: [
    {
      id: 'demo-claude',
      name: 'Claude Code (Demo)',
      description: 'Deterministic scripted Claude Code harness for product demos',
      defaultGeneratedTitle:
        'Fix concurrent 401 token refresh race condition and add 30s expiry leeway in acme-web auth client',
      rules: [
        {
          match: '/permission|test|approve/i',
          action: {
            type: 'permission',
            title: 'Run `pnpm test` in acme-web',
            kind: 'execute',
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
            onAllowReply:
              'All 14 tests in `src/api/auth.test.ts` passed in 182ms:\n\n- `coalesces concurrent refreshAccessToken calls` ✓\n- `clears inflight promise after rejection` ✓\n- `reuses cached token until expiry window` ✓',
            onRejectReply:
              'Skipped running tests. You can run `pnpm test` manually whenever you are ready.',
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
              'Updated `src/api/auth.ts` to coalesce concurrent refresh calls with an `inflightRefresh` single-flight promise and added a 30s expiry leeway check in `getCachedToken()`. You can inspect the exact diff in the Code Collab panel.',
          },
        },
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'I inspected `src/api/auth.ts` and found two race conditions:\n\n1. Concurrent calls to `refreshAccessToken()` issue duplicate `/api/auth/refresh` requests.\n2. `getCachedToken()` does not check `expiresAtMs` before returning a stale token.\n\nSay **"apply the fix"** if you want me to patch `src/api/auth.ts` directly, or **"run tests"** to trigger a permission check.',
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
              'Applied the single-flight refresh lock and 30s expiry leeway to `src/api/auth.ts`. Ready to run the test suite whenever you want.',
          },
        },
        {
          turn: 3,
          action: {
            type: 'permission',
            title: 'Run `pnpm test` in acme-web',
            kind: 'execute',
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
            onAllowReply:
              'All 14 unit tests passed (`src/api/auth.test.ts`, 182ms). The branch is clean and ready for review.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Got it! Everything in the demo workspace is in sync. Let me know if you want to apply a diff (`fix`) or run a permission-gated test (`test`).',
      },
    },
    {
      id: 'demo-codex',
      name: 'Codex (Demo)',
      description: 'Deterministic scripted Codex harness for backend & review demos',
      defaultGeneratedTitle:
        'Investigate duplicate Stripe invoice webhook retries and add idempotency guard to billing router',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Reviewed `src/routes/billing.ts`. Currently `handleBillingWebhook` only checks `event.attempt > 5`, without deduplicating `event.id`.\n\nRecommended fix:\n- Track processed event IDs in an idempotency table with a 24h TTL\n- Return `200 OK` immediately on duplicate delivery\n\nWant me to implement the idempotency guard?',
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
              'Added idempotency deduplication by `event.id` in `src/routes/billing.ts`. Duplicate webhook deliveries now short-circuit safely.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Codex (Demo) ready. Checked `acme-api` and confirmed all routes compile cleanly.',
      },
    },
    {
      id: 'demo-gemini',
      name: 'Gemini CLI (Demo)',
      description: 'Deterministic scripted Gemini harness for planning & release demos',
      defaultGeneratedTitle:
        'Prepare v2.4.0 production release checklist across acme-web, acme-api, and iOS/Android builds',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Here is the release summary for **v2.4.0**:\n\n1. **Auth single-flight refresh** (`acme-web`) — eliminates duplicate refresh calls under burst traffic\n2. **Billing webhook idempotency** (`acme-api`) — prevents duplicate invoice processing\n3. **Offline queue pill** (`acme-mobile`) — clear sync progress on iOS & Android\n\nAll checks are green and ready for rollout.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Gemini CLI (Demo) noted your update and refreshed the release checklist.',
      },
    },
    {
      id: 'demo-kimi',
      name: 'Kimi Code (Demo)',
      description: 'Deterministic scripted Kimi harness for mobile & systems demos',
      defaultGeneratedTitle:
        'Wire OfflineQueue SyncPillState indicator into SwiftUI toolbar with reconnect backoff unit tests',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Analyzed `Sources/Sync/OfflineQueue.swift`. Ready to wire the 3-state `SyncPillState` indicator into the SwiftUI toolbar and add unit tests for reconnect backoff.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Kimi Code (Demo) verified the workspace state — all mobile and storage checks are green.',
      },
    },
    {
      id: 'demo-devin',
      name: 'Devin CLI (Demo)',
      description: 'Deterministic scripted Devin harness for automation & CI demos',
      defaultGeneratedTitle:
        'Audit CI shard balance and nightly release automation across all four registered build machines',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Checked the CI pipeline and nightly schedules. All 4 machines (`MacBook Pro (Demo)`, `linux-gpu-01`, `prod-runner-us`, `mac-studio-lab`) are registered and ready for parallel runs.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Devin CLI (Demo) completed the automation check with zero warnings.',
      },
    },
  ],

  sessions: [
    {
      key: 'auth-refresh',
      title:
        'Fix concurrent 401 token refresh race condition and add 30s expiry leeway in acme-web auth client',
      agentId: 'demo-claude',
      repoId: 'acme-web',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.2,
      turns: [
        {
          authorId: 'local:maya-lin',
          authorName: 'Maya Lin',
          user: 'We saw users getting logged out when three dashboard widgets fire simultaneously right as an access token expires. Can you audit `src/api/auth.ts` for concurrent refresh races and propose a clean fix?',
          reply:
            'I audited `src/api/auth.ts` and traced the logout bug to two compounding issues:\n\n1. **Duplicate `/api/auth/refresh` requests**: Because `refreshAccessToken()` has no single-flight guard, three parallel 401 retries all call `/api/auth/refresh` with the same rotating refresh token. The first succeeds and revokes the old token; the second and third fail with `401 invalid_grant` and clear local auth state.\n2. **No expiry leeway in `getCachedToken()`**: Callers receive tokens with <5 seconds left on `expiresAtMs`, which expire mid-flight before reaching the API gateway.\n\n**Recommended fix**:\n- Hold a module-scoped `inflightRefresh: Promise<SessionToken> | null` so concurrent callers share one refresh network call and clear it in `.finally()`.\n- Enforce `REFRESH_LEEWAY_MS = 30_000` in `getCachedToken(nowMs = Date.now())` so expiring tokens proactively refresh before 401s happen.',
        },
        {
          authorId: 'local:daniel-park',
          authorName: 'Daniel Park',
          user: 'That matches what we saw in the auth gateway logs — three refresh hits within 12ms using the same token family. Go ahead and patch `src/api/auth.ts` with the single-flight lock and 30s expiry window.',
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
            'Updated `src/api/auth.ts` with both fixes:\n\n- Added `inflightRefresh` single-flight coalescing so concurrent callers share the active refresh promise and `.finally()` guarantees cleanup on both success and failure.\n- Added `REFRESH_LEEWAY_MS = 30_000` in `getCachedToken(nowMs = Date.now())` with an injectable clock parameter for deterministic unit tests.\n\nYou can inspect the exact changes in the Code Collab diff pane. Let me know if you want me to run `pnpm test` next.',
        },
        {
          authorId: 'local:maya-lin',
          authorName: 'Maya Lin',
          user: 'Looks super clean. Double-check what happens if the first refresh fails with a transient 503 — does the next caller retry cleanly instead of sticking on a rejected promise?',
          reply:
            'Yes — because `inflightRefresh = null` runs inside `.finally()`, the reference is cleared immediately when the promise settles (whether fulfilled or rejected). Any subsequent caller after a transient 503 starts a fresh `/api/auth/refresh` attempt instead of receiving the cached rejection.\n\nReady to run the test suite whenever you give the go-ahead (just ask me to **run tests** to verify with a permission prompt).',
        },
      ],
    },
    {
      key: 'billing-webhooks',
      title:
        'Investigate duplicate Stripe invoice webhook retries and add idempotency guard to billing router',
      agentId: 'demo-codex',
      repoId: 'acme-api',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.6,
      turns: [
        {
          authorId: 'local:daniel-park',
          authorName: 'Daniel Park',
          user: 'Stripe retried `invoice.paid` twice during yesterday’s EU latency spike and our billing router processed both deliveries. Can you inspect `src/routes/billing.ts` and outline how to make webhook handling idempotent?',
          reply:
            'In `src/routes/billing.ts`, `handleBillingWebhook(event)` only checks `if (event.attempt > 5)` and immediately returns `{ ok: true }` without recording or checking `event.id`.\n\nBecause Stripe guarantees at-least-once delivery (and retries on any timeout >5s), we should:\n1. Persist processed `event.id` values in an idempotency store (unique primary key with a 7-day retention window).\n2. Short-circuit duplicate deliveries with `200 OK` and `{ ok: true, deduplicated: true }` so Stripe stops retrying without re-applying credits or emitting duplicate receipts.\n3. Keep the `attempt > 5` circuit breaker only for genuinely unprocessable payloads and route them to the dead-letter queue.',
        },
        {
          authorId: 'local:priya-nair',
          authorName: 'Priya Nair',
          user: 'Should we also guard against out-of-order delivery when `invoice.paid` arrives before `customer.subscription.updated`?',
          reply:
            'Yes — storing `(subscriptionId, lastEventCreatedSec)` alongside the idempotency table prevents an older `customer.subscription.updated` event from overwriting a newer active entitlement state. Events with `event.created < lastEventCreatedSec` should still record their `event.id` and return `200 OK`, while skipping stale state mutations.',
        },
      ],
    },
    {
      key: 'release-checklist',
      title:
        'Prepare v2.4.0 production release checklist across acme-web, acme-api, and iOS/Android builds',
      agentId: 'demo-gemini',
      mode: 'live',
      createdAtOffsetHours: 1,
      turns: [
        {
          authorId: 'local:priya-nair',
          authorName: 'Priya Nair',
          user: 'We are cutting v2.4.0 at 5pm PT today. Draft a concise cross-team release checklist covering `acme-web`, `acme-api`, `acme-mobile`, and the desktop Sparkle updater.',
          reply:
            '### v2.4.0 Production Release Checklist\n\n- [x] **acme-web** (Maya Lin): Verify single-flight auth token refresh + 30s expiry leeway\n- [x] **acme-api** (Daniel Park): Confirm Stripe webhook idempotency guard and EU PgBouncer pool config\n- [x] **acme-mobile** (Elena Rostova): Verify iOS offline queue pill and Android IME composer insets on TestFlight / internal track\n- [ ] **Infra** (Marcus Vance): Run signed macOS Sparkle delta verification on `mac-studio-lab` and arm64 runner\n- [ ] **DX** (Samir Patel): Tag `v2.4.0`, publish release notes, and monitor error-rate dashboard for 30 minutes post-rollout',
        },
        {
          authorId: 'local:marcus-vance',
          authorName: 'Marcus Vance',
          user: 'Can we add a rollback trigger threshold to the checklist so on-call knows when to halt the staged desktop rollout?',
          reply:
            'Added rollback criteria:\n- **Halt staged rollout** if Electron renderer crash rate exceeds **0.3%** over any 15-minute window or if `/api/auth/refresh` 5xx rate exceeds **0.5%**.\n- **Desktop fallback**: Unpublish the `v2.4.0` appcast entry and keep `v2.3.4` pinned as latest while investigating on `prod-runner-us`.',
        },
      ],
    },
    ...BATCH_1_SESSIONS,
    ...BATCH_2_SESSIONS,
    ...BATCH_3_SESSIONS,
    ...BATCH_4_SESSIONS,
    ...BATCH_5_SESSIONS,
  ],

  today: buildWeeklyTodayEntries(),

  schedules: [
    {
      name: 'Daily PR Triage',
      prompt: 'Summarize open pull requests and highlight any CI failures from overnight runs.',
      cron: '0 9 * * 1-5',
      agentId: 'demo-claude',
      repoId: 'acme-web',
    },
    {
      name: 'Nightly Regression Audit',
      prompt: 'Inspect billing and auth integration test results and flag flaky suites.',
      cron: '0 2 * * *',
      agentId: 'demo-codex',
      repoId: 'acme-api',
    },
    {
      name: 'Weekly Release Digest',
      prompt: 'Compile merged features and fixes across acme-web, acme-api, and acme-mobile.',
      cron: '0 10 * * 5',
      agentId: 'demo-devin',
    },
  ],
};

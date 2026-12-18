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
      markdown: `## Today — Product Demo & v2.4 Launch Prep
- [x] Pre-seed Standard Demo Workspace (103 multi-turn sessions, 4 machines, 5 harnesses, 6 team members)
- [ ] Record v2.4 feature walkthrough with deterministic agent replies
  - Highlight single-flight auth token refresh diff in \`acme-web\` (Maya Lin)
  - Demo interactive permission approval dialog on \`Claude Code (Demo)\`
  - Show multi-machine selector (\`MacBook Pro (Demo)\`, \`linux-gpu-01\`, \`prod-runner-us\`, \`mac-studio-lab\`)
- [ ] Final sign-off on Stripe webhook idempotency PR with Daniel Park before 5pm freeze
## Team Standup Notes
- **Elena Rostova**: iOS offline queue pill and Android IME inset fixes verified on TestFlight & internal track
- **Marcus Vance**: EU PgBouncer pool tuning and macOS Sparkle delta verification green in staging
- **Priya Nair**: Release notes and customer migration checklist ready for v2.4.0 announcement`,
    },
    {
      dateOffsetDays: -1,
      markdown: `## Yesterday — Auth & Billing Hardening
- [x] Audited \`src/api/auth.ts\` with Maya Lin for concurrent 401 refresh races
- [x] Implemented single-flight \`inflightRefresh\` promise + 30s expiry leeway
- [x] Reviewed \`handleBillingWebhook\` retry deduplication with Daniel Park in \`acme-api\`
- [ ] Follow up with Marcus Vance on EU PgBouncer pool sizing (\`default_pool_size = 24\`)
## Highlights
- Zero P0/P1 regressions in nightly smoke suite across all 4 build machines`,
    },
    {
      dateOffsetDays: -2,
      markdown: `## Performance & Sidebar Virtualization
- [x] Profiled virtualized sidebar list with 120 sessions loaded (Maya Lin & Samir Patel)
  - Reduced frame time from 18.4ms -> 3.1ms
- [x] Benchmarked 500-row GFM Markdown table chunking in transcript view
- [x] Tuned dark-mode diff gutter contrast to 6.1:1 WCAG AA`,
    },
    {
      dateOffsetDays: -3,
      markdown: `## Mobile Sync & Deep Links
- [x] Elena Rostova finalized 3-state offline queue pill (\`Synced\`, \`Queued (N)\`, \`Retrying\`)
- [x] Added 18 table-driven unit tests for Unicode workspace slug deep links
- [x] Fixed Android IME bottom inset overlap on Pixel 9 and Galaxy S25`,
    },
    {
      dateOffsetDays: -4,
      markdown: `## Storage & Reliability
- [x] Daniel Park audited SQLite WAL growth during bulk imports (\`wal_autocheckpoint=1000\`)
- [x] Marcus Vance added structured \`shutdown_phase_ms\` timings for SIGTERM drain barrier
- [x] Enabled weak ETag \`304 Not Modified\` on workspace catalog endpoint (-74% bandwidth)`,
    },
    {
      dateOffsetDays: -5,
      markdown: `## Weekly Architecture Review
- [x] Elena Rostova & Daniel Park drafted multi-machine ephemeral presence RFC (30s heartbeat / 90s TTL)
- [x] Samir Patel ran 200-concurrent-turn synthetic load benchmark (p99 dispatch 41ms)
- [x] Priya Nair triaged Q4 onboarding funnel drop-off metrics`,
    },
    {
      dateOffsetDays: -6,
      markdown: `## Sprint Kickoff — v2.4 Milestone
- [x] Locked scope for v2.4: Auth refresh, Billing idempotency, Mobile offline queue, SearchBar Cmd+K hint
- [x] Marcus Vance provisioned \`linux-gpu-01\` and \`mac-studio-lab\` build nodes
- [x] Verified nightly changelog generator grouping (\`feat:\`, \`fix:\`, \`perf:\`)`,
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

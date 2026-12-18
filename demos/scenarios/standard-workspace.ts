import type { DemoScenario, DemoSessionSpec, DemoTodayEntry } from '../schema.ts';

const BULK_SESSION_TEMPLATES: ReadonlyArray<{
  title: string;
  repoId?: string;
  agentId: string;
  user: string;
  reply: string;
  isPinned?: boolean;
  isArchived?: boolean;
}> = [
  {
    title: 'Optimize virtualized session list scroll performance',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    isPinned: true,
    user: 'Profile the sidebar session list when 100+ sessions are loaded and reduce re-renders.',
    reply:
      'Memoized row selectors and hoisted date-group headers out of the scroll loop. Frame time dropped from 18.4ms to 3.1ms on 120 sessions.',
  },
  {
    title: 'Add rate-limit headers to /api/billing endpoints',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    isPinned: true,
    user: 'Expose `X-RateLimit-Remaining` and `Retry-After` on billing routes.',
    reply:
      'Added sliding-window middleware to `src/routes/billing.ts` with standard RFC 6585 headers and unit tests for burst exhaustion.',
  },
  {
    title: 'Design offline queue indicator for mobile sync',
    repoId: 'acme-mobile',
    agentId: 'demo-gemini',
    user: 'Outline the UI states for pending offline mutations on iOS and Android.',
    reply:
      'Proposed a 3-state pill (`Synced`, `Queued (N)`, `Retrying`) with exponential backoff telemetry and manual retry trigger.',
  },
  {
    title: 'Audit SQLite WAL checkpoint frequency under heavy writes',
    repoId: 'acme-api',
    agentId: 'demo-kimi',
    user: 'Check if WAL file grows unbounded during bulk session imports.',
    reply:
      'Set `wal_autocheckpoint=1000` and added a passive checkpoint after batch imports. Peak WAL size stays under 4 MB.',
  },
  {
    title: 'Automate nightly changelog draft from merged PRs',
    agentId: 'demo-devin',
    user: 'Draft a workflow that groups merged PRs by `feat:`, `fix:`, and `perf:` labels.',
    reply:
      'Created a deterministic release-note grouping template that excludes `chore:` and links each entry to its PR number.',
  },
  {
    title: 'Fix Cmd+K command palette focus trap on Safari',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Investigate why Escape fails to restore focus to the composer after closing Cmd+K.',
    reply:
      'Captured `document.activeElement` before portal mount and restored focus in `requestAnimationFrame` on close.',
  },
  {
    title: 'Harden JWT audience validation in auth middleware',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Ensure tokens minted for preview workers cannot authenticate against billing routes.',
    reply:
      'Enforced strict `aud` claim matching per service scope and added negative tests for cross-audience tokens.',
  },
  {
    title: 'Benchmark Markdown table rendering with 500 rows',
    repoId: 'acme-web',
    agentId: 'demo-gemini',
    user: 'Measure initial mount cost for large GFM tables in session transcripts.',
    reply:
      'Switched to incremental row chunking beyond 80 rows; initial paint improved by 4.2x with zero layout shift.',
  },
  {
    title: 'Add deep-link parser unit tests for workspace slugs',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Verify URL-encoded slugs and query fragments round-trip cleanly on iOS.',
    reply:
      'Added 18 table-driven parser cases covering Unicode slugs, trailing slashes, and focus anchors.',
  },
  {
    title: 'Migrate legacy webhook retry cron to exponential backoff',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Replace fixed 5-minute polling with jittered exponential backoff up to 6 hours.',
    reply:
      'Implemented `nextAttemptAt = now + min(6h, 30s * 2^attempt) * jitter(0.85..1.15)` with dead-letter tagging after 8 attempts.',
  },
  {
    title: 'Implement dark-mode contrast tokens for diff gutters',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Verify WCAG AA contrast for added/removed line numbers in dark theme.',
    reply:
      'Adjusted gutter foreground tokens to 6.1:1 contrast ratio while keeping diff background tint subtle.',
  },
  {
    title: 'Review Postgres connection pool sizing for EU region',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Calculate optimal PgBouncer transaction pool size for 12 worker replicas.',
    reply:
      'Recommended `default_pool_size = 24` per replica group with `max_client_conn = 400` and 15s idle timeout.',
  },
  {
    title: 'Summarize Q4 customer onboarding drop-off metrics',
    agentId: 'demo-gemini',
    user: 'Highlight the top 3 friction points from onboarding funnel telemetry.',
    reply:
      'Top drop-offs: (1) local repo folder selection (28%), (2) API key configuration (19%), (3) first agent probe latency (11%).',
  },
  {
    title: 'Refactor SwiftUI split-view sidebar state restoration',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Preserve last selected session across app cold restarts on iPadOS.',
    reply:
      'Persisted `NavigationSplitView` selection via `@SceneStorage` with graceful fallback when a session is archived.',
  },
  {
    title: 'Add structured JSON logging for daemon shutdown barrier',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Emit phase timings for drain, flush, and socket unlink during SIGTERM.',
    reply:
      'Added `shutdown_phase_ms` telemetry fields for each resource close hook with a 5s hard watchdog.',
  },
  {
    title: 'Investigate flaky drag-and-drop attachment preview',
    repoId: 'acme-web',
    agentId: 'demo-claude',
    user: 'Fix duplicate drop events when dragging files across nested dropzones.',
    reply:
      'Replaced `dragleave` counter with `relatedTarget` containment checks; duplicate overlays are gone.',
  },
  {
    title: 'Add ETag caching to workspace catalog endpoint',
    repoId: 'acme-api',
    agentId: 'demo-codex',
    user: 'Return `304 Not Modified` when workspace metadata revision is unchanged.',
    reply:
      'Computed weak ETag from `(workspaceId, metaRevision)` and reduced catalog bandwidth by 74%.',
  },
  {
    title: 'Draft architecture RFC for multi-machine presence',
    agentId: 'demo-gemini',
    user: 'Compare ephemeral CRDT heartbeats vs durable lastSeen timestamps.',
    reply:
      'Ephemeral heartbeats (30s interval, 90s TTL) eliminate write amplification and separate transport health from machine offline state.',
  },
  {
    title: 'Fix Android keyboard inset overlap in chat composer',
    repoId: 'acme-mobile',
    agentId: 'demo-kimi',
    user: 'Ensure IME bottom insets animate smoothly on Pixel 9 and Samsung S25.',
    reply:
      'Enabled `WindowInsetsAnimationCompat` callback and pinned composer padding to `ime()` minus `navigationBars()`.',
  },
  {
    title: 'Set up synthetic load generator for 200 concurrent turns',
    repoId: 'acme-api',
    agentId: 'demo-devin',
    user: 'Create a repeatable load profile that tracks p50/p95/p99 turn dispatch latency.',
    reply:
      'Added deterministic harness emitting HDR histogram percentiles; p99 dispatch stays under 42ms at 200 concurrent turns.',
  },
];

const EXTRA_TOPIC_SUFFIXES: ReadonlyArray<{
  prefix: string;
  phase: string;
  archived?: boolean;
}> = [
  { prefix: '', phase: 'implementation' },
  { prefix: 'Follow-up: ', phase: 'edge-case verification' },
  { prefix: 'Perf pass: ', phase: 'benchmarking & profiling' },
  { prefix: 'PR review: ', phase: 'code review feedback' },
  { prefix: 'Postmortem: ', phase: 'regression guard & tests', archived: true },
];

function buildBulkSessions(): DemoSessionSpec[] {
  const sessions: DemoSessionSpec[] = [];
  let index = 0;

  // 5 phases x 20 templates = 100 rich historical sessions (+ 3 live featured = 103 total)
  for (let pass = 0; pass < EXTRA_TOPIC_SUFFIXES.length; pass += 1) {
    const suffix = EXTRA_TOPIC_SUFFIXES[pass]!;
    for (let i = 0; i < BULK_SESSION_TEMPLATES.length; i += 1) {
      const tpl = BULK_SESSION_TEMPLATES[i]!;
      index += 1;
      const title = `${suffix.prefix}${tpl.title}`;
      const offsetHours = 2 + index * 3;
      const isArchived = Boolean(suffix.archived || tpl.isArchived);
      const isPinned = pass === 0 && Boolean(tpl.isPinned);

      sessions.push({
        key: `bulk-${String(index).padStart(3, '0')}`,
        title,
        agentId: tpl.agentId,
        ...(tpl.repoId ? { repoId: tpl.repoId } : {}),
        mode: 'fast',
        isPinned,
        isArchived,
        createdAtOffsetHours: offsetHours,
        turns: [
          {
            user: pass === 0 ? tpl.user : `[${suffix.phase}] ${tpl.user}`,
            reply:
              pass === 0
                ? tpl.reply
                : `${tpl.reply}\n\nCompleted **${suffix.phase}** pass with all checks passing.`,
          },
          ...(i % 3 === 0
            ? [
                {
                  user: 'Any remaining edge cases or follow-ups before we merge?',
                  reply:
                    'Verified edge cases and confirmed zero regressions across unit and integration suites. Ready to merge.',
                },
              ]
            : []),
        ],
      });
    }
  }

  return sessions;
}

function buildWeeklyTodayEntries(): DemoTodayEntry[] {
  return [
    {
      dateOffsetDays: 0,
      markdown: `## Today — Product Demo & v2.4 Launch Prep
- [x] Pre-seed Standard Demo Workspace (100+ sessions, 4 machines, 5 harnesses)
- [ ] Record v2.4 feature walkthrough with deterministic agent replies
  - Highlight single-flight auth token refresh diff in \`acme-web\`
  - Demo interactive permission approval dialog on \`Claude Code (Demo)\`
  - Show multi-machine selector (\`MacBook Pro (Demo)\`, \`linux-gpu-01\`, \`prod-runner-us\`, \`mac-studio-lab\`)
- [ ] Final sign-off on billing webhook idempotency PR before 5pm freeze
## Notes
- \`build-e2e-fast\` + preset cache brings cold-to-ready demo launch down to ~3s`,
    },
    {
      dateOffsetDays: -1,
      markdown: `## Yesterday — Auth & Billing Hardening
- [x] Audited \`src/api/auth.ts\` for concurrent 401 refresh races
- [x] Implemented single-flight \`inflightRefresh\` promise + 30s expiry leeway
- [x] Reviewed \`handleBillingWebhook\` retry deduplication in \`acme-api\`
- [ ] Follow up with infra team on EU PgBouncer pool sizing (\`default_pool_size = 24\`)
## Standup Highlights
- Zero P0/P1 regressions in nightly smoke suite`,
    },
    {
      dateOffsetDays: -2,
      markdown: `## Performance & Sidebar Virtualization
- [x] Profiled sidebar list with 120 sessions loaded
  - Reduced frame time from 18.4ms -> 3.1ms
- [x] Benchmarked 500-row Markdown table chunking in transcript view
- [x] Tuned dark-mode diff gutter contrast to 6.1:1 WCAG AA`,
    },
    {
      dateOffsetDays: -3,
      markdown: `## Mobile Sync & Deep Links
- [x] Designed 3-state offline queue pill (\`Synced\`, \`Queued (N)\`, \`Retrying\`)
- [x] Added 18 table-driven unit tests for Unicode workspace slug deep links
- [x] Fixed Android IME bottom inset overlap on Pixel 9`,
    },
    {
      dateOffsetDays: -4,
      markdown: `## Storage & Reliability
- [x] Audited SQLite WAL growth during bulk imports (\`wal_autocheckpoint=1000\`)
- [x] Added structured \`shutdown_phase_ms\` timings for SIGTERM drain barrier
- [x] Enabled weak ETag \`304 Not Modified\` on workspace catalog endpoint (-74% bandwidth)`,
    },
    {
      dateOffsetDays: -5,
      markdown: `## Weekly Architecture Review
- [x] Drafted multi-machine ephemeral presence RFC (30s heartbeat / 90s TTL)
- [x] Ran 200-concurrent-turn synthetic load benchmark (p99 dispatch 42ms)
- [x] Triaged Q4 onboarding funnel drop-off metrics`,
    },
    {
      dateOffsetDays: -6,
      markdown: `## Sprint Kickoff — v2.4 Milestone
- [x] Locked scope for v2.4: Auth refresh, Billing idempotency, SearchBar Cmd+K hint
- [x] Provisioned \`linux-gpu-01\` and \`mac-studio-lab\` build nodes
- [x] Verified nightly changelog generator grouping (\`feat:\`, \`fix:\`, \`perf:\`)`,
    },
  ];
}

export const standardWorkspaceScenario: DemoScenario = {
  id: 'standard',
  name: 'Standard Demo Workspace',
  description:
    'Rich pre-seeded recording workspace with 4 machines, 5 mock harnesses, 3 fake repos, 103 sessions, 7 days of Today notes, and schedules.',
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
      defaultGeneratedTitle: 'Refactor auth token refresh',
      rules: [
        {
          match: '/permission|test|approve|运行测试|权限/i',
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
          match: '/diff|edit|fix|patch|修改|实现|加上/i',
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
      defaultGeneratedTitle: 'Billing webhook idempotency',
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
      defaultGeneratedTitle: 'Release v2.4 planning',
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
      defaultGeneratedTitle: 'Mobile offline sync queue',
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
      defaultGeneratedTitle: 'CI & release automation',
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
      title: 'Refactor auth token refresh flow',
      agentId: 'demo-claude',
      repoId: 'acme-web',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.2,
      turns: [
        {
          user: 'Audit src/api/auth.ts for concurrent token refresh races and propose a clean fix.',
          reply:
            'I audited `src/api/auth.ts` and spotted two issues:\n\n1. **Duplicate refresh calls**: Two parallel 401 retries will both invoke `refreshAccessToken()` simultaneously.\n2. **Missing expiry window**: `getCachedToken()` returns tokens that are seconds away from expiring.\n\nI recommend adding a shared `inflightRefresh` promise and a 30-second expiry leeway.',
        },
        {
          user: 'Looks great — go ahead and update src/api/auth.ts with the single-flight lock.',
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
            'Done! I updated `src/api/auth.ts` with:\n\n- `inflightRefresh` single-flight deduplication (cleared in `.finally()`)\n- `REFRESH_LEEWAY_MS = 30_000` expiry check in `getCachedToken()`\n\nYou can review the changes in the diff view or ask me to run the test suite next.',
        },
      ],
    },
    {
      key: 'billing-webhooks',
      title: 'Investigate billing webhook retries',
      agentId: 'demo-codex',
      repoId: 'acme-api',
      mode: 'live',
      isPinned: true,
      createdAtOffsetHours: 0.6,
      turns: [
        {
          user: 'Check src/routes/billing.ts and tell me if duplicate webhook deliveries are handled safely.',
          reply:
            'In `src/routes/billing.ts`, `handleBillingWebhook` currently checks `event.attempt > 5`, but it does **not** track previously processed `event.id` values. Adding an idempotency set (or database unique key) will make retries completely safe.',
        },
      ],
    },
    {
      key: 'release-checklist',
      title: 'Release checklist for v2.4',
      agentId: 'demo-gemini',
      mode: 'live',
      createdAtOffsetHours: 1,
      turns: [
        {
          user: 'Draft a concise release checklist for v2.4 across acme-web and acme-api.',
          reply:
            '### v2.4 Release Checklist\n\n- [x] Verify single-flight auth token refresh in `acme-web`\n- [x] Confirm billing webhook retry cap in `acme-api`\n- [ ] Run staging smoke suite\n- [ ] Tag `v2.4.0` and publish release notes',
        },
      ],
    },
    ...buildBulkSessions(),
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

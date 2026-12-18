import type { DemoScenario } from '../schema.ts';

export const standardWorkspaceScenario: DemoScenario = {
  id: 'standard',
  name: 'Standard Demo Workspace',
  description:
    'Pre-seeded recording workspace with fake repos, connectable demo agents, session history, Today notes, and schedules.',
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
  ],

  agents: [
    {
      id: 'demo-claude',
      name: 'Claude Code (Demo)',
      description: 'Deterministic scripted Claude Code agent for product demos',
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
      description: 'Deterministic scripted Codex agent for backend & review demos',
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
      description: 'Deterministic scripted Gemini agent for planning & release demos',
      defaultGeneratedTitle: 'Release v2.4 planning',
      rules: [
        {
          turn: 1,
          action: {
            type: 'reply',
            text: 'Here is the release summary for **v2.4.0**:\n\n1. **Auth single-flight refresh** (`acme-web`) — eliminates duplicate refresh calls under burst traffic\n2. **Billing webhook idempotency** (`acme-api`) — prevents duplicate invoice processing\n3. **SearchBar Cmd+K hint** (`acme-web`) — improves discoverability\n\nAll checks are green and ready for rollout.',
          },
        },
      ],
      fallback: {
        type: 'reply',
        text: 'Gemini CLI (Demo) noted your update and refreshed the release checklist.',
      },
    },
  ],

  sessions: [
    {
      key: 'auth-refresh',
      title: 'Refactor auth token refresh flow',
      agentId: 'demo-claude',
      repoId: 'acme-web',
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
      turns: [
        {
          user: 'Draft a concise release checklist for v2.4 across acme-web and acme-api.',
          reply:
            '### v2.4 Release Checklist\n\n- [x] Verify single-flight auth token refresh in `acme-web`\n- [x] Confirm billing webhook retry cap in `acme-api`\n- [ ] Run staging smoke suite\n- [ ] Tag `v2.4.0` and publish release notes',
        },
      ],
    },
  ],

  today: [
    {
      dateOffsetDays: 0,
      items: [
        'Record v2.4 product walkthrough using Lody Demo workspace',
        'Review auth token refresh diff in acme-web',
        'Ship billing webhook idempotency guard before 5pm freeze',
      ],
    },
  ],

  schedules: [
    {
      name: 'Daily PR Triage',
      prompt: 'Summarize open pull requests and highlight any CI failures from overnight runs.',
      cron: '0 9 * * 1-5',
      agentId: 'demo-claude',
      repoId: 'acme-web',
    },
  ],
};

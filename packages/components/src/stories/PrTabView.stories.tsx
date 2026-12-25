import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import type {
  GitHubCheckRun,
  GitHubIssueComment,
  GitHubPullRequestDetails,
  GitHubPullRequestCommit,
  GitHubPullRequestFile,
  GitHubReview,
  GitHubReviewComment,
  GitHubReviewThread,
  GitHubUser,
} from '@lody/shared';
import { PrTabView, type PrTabViewData } from '@/components/sessions/pr-tab-view';
import { VaulDrawerBody } from '@/components/mobile/vaul-drawer-edge-back-zone';
import { Drawer, DrawerContent, DrawerTitle } from '@/ui/drawer';
import type { UseGitHubPrDiffResult } from '@/hooks/use-github-pr-diff';
import type { PrCommitSelection } from '@/lib/github-pr-diff';

const drawerScene = stylex.create({
  fullPage: { width: '100%', maxWidth: 'none', inset: 0, borderWidth: 0, borderRadius: 0 },
});

const prStory = stylex.create({
  back: {
    marginLeft: 'calc(var(--spacing) * -1)',
    display: 'inline-flex',
    height: 'calc(var(--spacing) * 7)',
    width: 'calc(var(--spacing) * 7)',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 'var(--radius-sm)',
    backgroundColor: {
      default: null,
      '@media (hover: hover)': { ':hover': 'hsl(var(--muted) / 1)' },
    },
  },
  phone: {
    marginInline: 'auto',
    height: '100vh',
    width: 390,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 1)',
    backgroundColor: 'hsl(var(--background) / 1)',
    boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
  },
});
const storyLayout = stylex.create({
  frame: {
    height: '100vh',
    width: '100%',
    'background-color': 'hsl(var(--background) / 1)',
  },
});

const alice: GitHubUser = {
  login: 'alice',
  id: 1,
  avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
  htmlUrl: 'https://github.com/alice',
};
const bob: GitHubUser = {
  login: 'bob',
  id: 2,
  avatarUrl: 'https://avatars.githubusercontent.com/u/2?v=4',
  htmlUrl: 'https://github.com/bob',
};

const basePr: GitHubPullRequestDetails = {
  number: 42,
  nodeId: 'PR_kwDO_storybook',
  title: 'Add PR tab to the session viewer',
  body:
    'This PR wires up a new in-app PR tab that fetches PR metadata, review threads, ' +
    'issue comments, and CI status from the GitHub API.\n\n' +
    '### Highlights\n\n' +
    '- Pure view + container split for Storybook-friendliness\n' +
    '- Review threads can jump back to the diff viewer\n' +
    '- Inline comment composer posts directly to GitHub',
  state: 'open',
  merged: false,
  draft: false,
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42',
  baseRef: 'main',
  baseSha: 'base0000000000',
  headRef: 'feat/pr-tab-for-github-worktree',
  headSha: 'deadbeefcafef00d',
  user: alice,
  createdAt: new Date(Date.now() - 1000 * 60 * 60 * 5).toISOString(),
  updatedAt: new Date(Date.now() - 1000 * 60 * 15).toISOString(),
  mergedAt: null,
  closedAt: null,
  additions: 524,
  deletions: 38,
  changedFiles: 9,
  commits: 4,
  mergeable: true,
  mergeableState: 'clean',
};

const reviewComment = (overrides: Partial<GitHubReviewComment>): GitHubReviewComment => ({
  id: Math.random() * 1e9,
  nodeId: 'RC_1',
  pullRequestReviewId: null,
  body: 'Looks good.',
  path: 'packages/components/src/components/sessions/pr-tab-view.tsx',
  commitId: 'deadbeefcafef00d',
  originalCommitId: 'deadbeefcafef00d',
  diffHunk: '',
  subjectType: 'line',
  user: bob,
  authorAssociation: 'MEMBER',
  createdAt: new Date(Date.now() - 1000 * 60 * 45).toISOString(),
  updatedAt: new Date(Date.now() - 1000 * 60 * 40).toISOString(),
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42#discussion_r1',
  line: 128,
  originalLine: 128,
  side: 'RIGHT',
  startLine: null,
  originalStartLine: null,
  startSide: null,
  ...overrides,
});

const threadOneHunk = [
  '@@ -120,6 +120,12 @@ export const PrTabView = memo(function PrTabView({',
  '   const { t } = useTranslation();',
  '   const pr = data?.pullRequest;',
  '-  const conversation = buildConversation(data);',
  '+  const conversation = data',
  '+    ? buildConversation(data.issueComments, data.reviewThreads, data.reviews)',
  '+    : [];',
].join('\n');

const threadTwoHunk = [
  '@@ -706,4 +706,7 @@ export async function githubFetchReviewThreads(',
  '   const commits = await fetchCommits(token, repo, pr);',
  '+  const head = commits.at(-1);',
  '+  if (!head) return [];',
  '   return threads.filter((thread) => thread.commitId === head.sha);',
].join('\n');

const threadOne: GitHubReviewThread = {
  id: 101,
  anchor: {
    path: 'packages/components/src/components/sessions/pr-tab-view.tsx',
    line: 128,
    side: 'RIGHT',
    startLine: null,
    startSide: null,
  },
  comments: [
    reviewComment({
      id: 1,
      pullRequestReviewId: 301,
      body: 'Consider wrapping this in `memo()` — we re-render every time the composer state updates.',
    }),
    reviewComment({
      id: 2,
      pullRequestReviewId: 301,
      user: alice,
      body: 'Good call — just pushed a fix.',
      createdAt: new Date(Date.now() - 1000 * 60 * 20).toISOString(),
    }),
  ],
  outdated: false,
  diffHunk: threadOneHunk,
  subjectType: 'line',
};

const threadTwo: GitHubReviewThread = {
  id: 102,
  anchor: {
    path: 'packages/shared/src/github-api.ts',
    line: 712,
    side: 'RIGHT',
    startLine: null,
    startSide: null,
  },
  comments: [
    reviewComment({
      id: 3,
      pullRequestReviewId: 302,
      user: alice,
      body: 'What happens when the commit ref has been force-pushed past? Should we surface a fallback here?',
      path: 'packages/shared/src/github-api.ts',
      line: 712,
    }),
  ],
  outdated: true,
  diffHunk: threadTwoHunk,
  subjectType: 'line',
};

const issueCommentOne: GitHubIssueComment = {
  id: 201,
  nodeId: 'IC_1',
  body: 'Nice work — one thought: can we add analytics when the PR tab opens?',
  user: bob,
  authorAssociation: 'MEMBER',
  createdAt: new Date(Date.now() - 1000 * 60 * 60).toISOString(),
  updatedAt: new Date(Date.now() - 1000 * 60 * 60).toISOString(),
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42#issuecomment-201',
  issueUrl: 'https://github.com/loro-dev/lody/issues/42',
};

const issueCommentTwo: GitHubIssueComment = {
  id: 202,
  nodeId: 'IC_2',
  body: 'Just added a posthog event for this.',
  user: alice,
  authorAssociation: 'MEMBER',
  createdAt: new Date(Date.now() - 1000 * 60 * 10).toISOString(),
  updatedAt: new Date(Date.now() - 1000 * 60 * 10).toISOString(),
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42#issuecomment-202',
  issueUrl: 'https://github.com/loro-dev/lody/issues/42',
};

const reviewApproved: GitHubReview = {
  id: 301,
  nodeId: 'PRR_1',
  body: 'LGTM — nice cleanup of the cache layer. Ship it!',
  state: 'approved',
  user: bob,
  authorAssociation: 'MEMBER',
  commitId: 'deadbeefcafef00d',
  submittedAt: new Date(Date.now() - 1000 * 60 * 30).toISOString(),
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42#pullrequestreview-301',
};

const reviewChangesRequested: GitHubReview = {
  id: 302,
  nodeId: 'PRR_2',
  body: 'Overall direction looks great, but we need to address the feedback on the review fetcher before landing.',
  state: 'changes_requested',
  user: alice,
  authorAssociation: 'MEMBER',
  commitId: 'deadbeefcafef00d',
  submittedAt: new Date(Date.now() - 1000 * 60 * 50).toISOString(),
  htmlUrl: 'https://github.com/loro-dev/lody/pull/42#pullrequestreview-302',
};

function makeCheckRun(overrides: Partial<GitHubCheckRun>): GitHubCheckRun {
  return {
    id: Math.random() * 1e9,
    name: 'check',
    status: 'completed',
    conclusion: 'success',
    htmlUrl: null,
    startedAt: null,
    completedAt: null,
    appName: 'GitHub Actions',
    ...overrides,
  };
}

const passingChecks = {
  status: 'completed' as const,
  conclusion: 'success' as const,
  total: 3,
  runs: [
    makeCheckRun({ id: 1, name: 'build' }),
    makeCheckRun({ id: 2, name: 'lint' }),
    makeCheckRun({ id: 3, name: 'test' }),
  ],
};

const runningChecks = {
  status: 'in_progress' as const,
  conclusion: null,
  total: 3,
  runs: [
    makeCheckRun({ id: 1, name: 'build', status: 'completed', conclusion: 'success' }),
    makeCheckRun({ id: 2, name: 'lint', status: 'in_progress', conclusion: null }),
    makeCheckRun({ id: 3, name: 'test', status: 'queued', conclusion: null }),
  ],
};

const failingChecks = {
  status: 'completed' as const,
  conclusion: 'failure' as const,
  total: 4,
  runs: [
    makeCheckRun({ id: 1, name: 'build', conclusion: 'success' }),
    makeCheckRun({
      id: 2,
      name: 'lint',
      conclusion: 'failure',
      htmlUrl: 'https://github.com/loro-dev/lody/actions/runs/1/job/lint',
    }),
    makeCheckRun({
      id: 3,
      name: 'typecheck',
      conclusion: 'failure',
      htmlUrl: 'https://github.com/loro-dev/lody/actions/runs/1/job/typecheck',
    }),
    makeCheckRun({ id: 4, name: 'test', conclusion: 'success' }),
  ],
};

const baseData: PrTabViewData = {
  pullRequest: basePr,
  reviewThreads: [threadOne, threadTwo],
  reviews: [reviewApproved, reviewChangesRequested],
  issueComments: [issueCommentOne, issueCommentTwo],
  checkRuns: passingChecks,
};

const storyCommits: GitHubPullRequestCommit[] = [
  {
    sha: 'commit1111111111',
    message: 'Add the PR changes surface',
    authorLogin: 'alice',
    authoredAt: '2026-09-29T22:30:00.000Z',
    htmlUrl: 'https://github.com/loro-dev/lody/commit/commit1111111111',
    parentSha: 'base0000000000',
  },
  {
    sha: 'deadbeefcafef00d',
    message: 'Polish the diff controls',
    authorLogin: 'alice',
    authoredAt: '2026-09-30T00:15:00.000Z',
    htmlUrl: 'https://github.com/loro-dev/lody/commit/deadbeefcafef00d',
    parentSha: 'commit1111111111',
  },
];

const storyFiles: GitHubPullRequestFile[] = [
  {
    path: 'README.md',
    previousPath: null,
    status: 'modified',
    additions: 4,
    deletions: 1,
    changes: 5,
    sha: 'readme000000000',
    blobUrl: 'https://github.com/loro-dev/lody/blob/deadbeefcafef00d/README.md',
    rawUrl: null,
    patch: null,
  },
  {
    path: 'packages/components/src/components/sessions/pr-tab-view.tsx',
    previousPath: null,
    status: 'modified',
    additions: 15,
    deletions: 3,
    changes: 18,
    sha: 'view00000000000',
    blobUrl:
      'https://github.com/loro-dev/lody/blob/deadbeefcafef00d/packages/components/src/components/sessions/pr-tab-view.tsx',
    rawUrl: null,
    patch: null,
  },
];

const storyFileContent = new Map([
  [
    'README.md',
    {
      status: 'ready' as const,
      oldText: '# Lody\n\nReview code.',
      newText: '# Lody\n\nReview code in the session PR tab.\n',
    },
  ],
  [
    'packages/components/src/components/sessions/pr-tab-view.tsx',
    {
      status: 'ready' as const,
      oldText: 'const tab = "Summary";\n',
      newText: 'const tab = "Summary";\nconst changes = "Changes";\n',
    },
  ],
]);

const storyChanges: UseGitHubPrDiffResult & {
  selection: PrCommitSelection;
  onSelectionChange: (selection: PrCommitSelection) => void;
} = {
  state: 'ready',
  commits: storyCommits,
  files: storyFiles,
  range: { from: 'base0000000000', to: 'deadbeefcafef00d', historical: false },
  mergeBaseSha: 'base0000000000',
  error: null,
  contentByPath: storyFileContent,
  refresh: async () => {},
  loadFile: async () => {},
  selection: { type: 'all' },
  onSelectionChange: () => {},
};

const changesData: PrTabViewData = { ...baseData, changes: storyChanges };

const storyCallbacks = {
  onRefresh: () => {
    /* no-op in stories */
  },
  onPostComment: async (body: string) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    // eslint-disable-next-line no-console
    console.log('[story] posted comment:', body);
  },
  onGrantChecksPermission: () => {
    // eslint-disable-next-line no-console
    console.log('[story] open GitHub app install page');
  },
  onSelectMergeMethod: (method: 'merge' | 'squash' | 'rebase') => {
    // eslint-disable-next-line no-console
    console.log('[story] selected merge method', method);
  },
  onMerge: async (method: 'merge' | 'squash' | 'rebase') => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    // eslint-disable-next-line no-console
    console.log('[story] merge clicked', method);
  },
  onSetState: async (nextState: 'open' | 'closed') => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    // eslint-disable-next-line no-console
    console.log('[story] set state', nextState);
  },
  onMarkReadyForReview: async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    // eslint-disable-next-line no-console
    console.log('[story] mark ready for review');
  },
  onPreferExternalBrowser: () => {
    // eslint-disable-next-line no-console
    console.log('[story] prefer external browser');
  },
  onOpenGitHostSettings: () => {
    // eslint-disable-next-line no-console
    console.log('[story] open git host settings');
  },
  onOpenLinkSettings: () => {
    // eslint-disable-next-line no-console
    console.log('[story] open link settings');
  },
  mergeMethod: 'merge' as const,
};

const meta = {
  title: 'Sessions/PrTabView',
  component: PrTabView,
  parameters: {
    layout: 'fullscreen',
  },
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frame)}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PrTabView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OpenCiPassed: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    ...storyCallbacks,
  },
};

export const Stack: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        stack: {
          number: 7,
          position: 2,
          size: 3,
          baseRef: 'main',
          pullRequests: [
            {
              number: 41,
              title: 'Add the data model',
              state: 'closed',
              draft: false,
              merged: true,
            },
            {
              number: 42,
              title: 'Add the API endpoints',
              state: 'open',
              draft: false,
              merged: false,
            },
            {
              number: 43,
              title: 'Build the settings UI',
              state: 'open',
              draft: true,
              merged: false,
            },
          ],
        },
      },
    },
  },
};

export const Changes: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: changesData,
    initialTab: 'changes',
    ...storyCallbacks,
  },
  render: function ChangesStory(args) {
    const [selection, setSelection] = useState<PrCommitSelection>({ type: 'all' });
    return (
      <PrTabView
        {...args}
        data={{
          ...args.data!,
          changes: { ...storyChanges, selection, onSelectionChange: setSelection },
        }}
      />
    );
  },
};

export const OpenCiRunning: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: { ...baseData, checkRuns: runningChecks },
    ...storyCallbacks,
  },
};

export const OpenCiFailed: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: { ...baseData, checkRuns: failingChecks },
    ...storyCallbacks,
  },
};

export const Merged: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        state: 'closed',
        merged: true,
        mergedAt: new Date(Date.now() - 1000 * 60 * 30).toISOString(),
        closedAt: new Date(Date.now() - 1000 * 60 * 30).toISOString(),
      },
    },
    branchExists: true,
    onDeleteBranch: () => {
      /* no-op in stories */
    },
    ...storyCallbacks,
  },
};

export const Closed: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        state: 'closed',
        merged: false,
        closedAt: new Date(Date.now() - 1000 * 60 * 90).toISOString(),
      },
      checkRuns: { status: 'none', conclusion: null, total: 0, runs: [] },
    },
    ...storyCallbacks,
  },
};

export const LongBody: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        body: [
          '## Summary',
          'Wire the PR badge into a new in-app **PR tab** so reviewers never leave the app.',
          '### Fetches',
          '- Title / body / branches',
          '- Review threads (reuse existing component)',
          '- Issue comments',
          '- `check-runs` summary',
          '```ts',
          "const result = await githubFetchPullRequestDetails(token, 'loro-dev/lody', 42);",
          '```',
          '> Reviewers can click a review thread to open the corresponding line in the diff viewer.',
          '## Related issue',
          'Closes #41.',
          '## Problem / pressure',
          'Reviewers bounce between the app and GitHub for every review round, and lose the',
          'session context each time they do.',
          '## Approach',
          '- Fetch PR details, threads, reviews and checks in one hook',
          '- Render them in a side-panel tab next to the conversation',
          '- Keep merge, close and ready-for-review in the header',
          '## Verification',
          '- `pnpm check`',
          '- Manual walk through open, draft, merged and closed PRs',
        ].join('\n'),
      },
    },
    ...storyCallbacks,
  },
};

export const PublicReadOnly: Story = {
  args: {
    repoFullName: 'owner/public-repo',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    onRefresh: async () => {},
  },
};

export const Loading: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'loading',
    data: null,
    ...storyCallbacks,
  },
};

export const ErrorState: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'error',
    data: null,
    error: 'GitHub request failed: 404 Not Found',
    ...storyCallbacks,
  },
};

export const ErrorUnlinkedExternalLink: Story = {
  args: {
    repoFullName: 'recall-org/Recall',
    prNumber: 661,
    isAssociated: false,
    state: 'error',
    data: null,
    error:
      'Repository "recall-org/Recall" is not linked to your workspace. Add it in Settings → Integrations → GitHub.',
    ...storyCallbacks,
  },
};

/** Association/identity not yet confirmed server-side: the verified cause stays inline. */
export const ErrorIdentityBlocked: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'error',
    data: null,
    error:
      'Cannot verify this session’s repository identity. GitHub operations are paused. Retry after reconnecting to Lody. If the repository was removed, reinstalled or renamed, ask a workspace administrator to verify the original repository and PR association; a matching name alone is not enough.',
    ...storyCallbacks,
  },
};

export const ChecksPermissionMissing: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: { ...baseData, checkRuns: { status: 'none', conclusion: null, total: 0, runs: [] } },
    checksPermissionError: true,
    ...storyCallbacks,
  },
};

export const MergeConflict: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, mergeable: false, mergeableState: 'dirty' },
    },
    ...storyCallbacks,
  },
};

/** The owning session offers the agent's "Resolve conflicts": an ordinary enabled command. */
export const MergeConflictResolvable: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, mergeable: false, mergeableState: 'dirty' },
      checkRuns: failingChecks,
    },
    onResolveConflicts: () => {
      // eslint-disable-next-line no-console
      console.log('[story] resolve conflicts');
    },
    ...storyCallbacks,
  },
};

export const MergeChecking: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, mergeable: null, mergeableState: 'unknown' },
    },
    ...storyCallbacks,
  },
};

export const MergeBlocked: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, mergeable: true, mergeableState: 'blocked' },
    },
    ...storyCallbacks,
  },
};

export const QueuedInMergeQueue: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        mergeQueue: {
          enabled: true,
          inQueue: true,
          mergeMethod: 'squash',
          entry: { id: 'MQE_storybook_1', position: 2, state: 'AWAITING_CHECKS' },
        },
      },
    },
    onDequeuePullRequest: async () => {},
    ...storyCallbacks,
  },
};

export const AutoMergeWhenReady: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        mergeable: true,
        mergeableState: 'blocked',
        mergeQueue: {
          enabled: true,
          inQueue: false,
          mergeMethod: 'squash',
          entry: null,
        },
        autoMerge: {
          enabled: true,
          allowed: true,
          mergeMethod: 'squash',
          viewerCanEnable: true,
          viewerCanDisable: true,
        },
      },
    },
    onDisableAutoMerge: async () => {},
    ...storyCallbacks,
  },
};

export const Draft: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, draft: true, mergeableState: 'draft' },
    },
    ...storyCallbacks,
  },
};

export const DraftMarkingReady: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, draft: true, mergeableState: 'draft' },
    },
    isMarkingReady: true,
    ...storyCallbacks,
  },
};

export const Merging: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    isMerging: true,
    ...storyCallbacks,
  },
};

export const MergeMethodMerge: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    ...storyCallbacks,
    mergeMethod: 'merge',
  },
};

export const MergeMethodSquash: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    ...storyCallbacks,
    mergeMethod: 'squash',
  },
};

export const MergeMethodRebase: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    ...storyCallbacks,
    mergeMethod: 'rebase',
  },
};

export const NoComments: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      reviewThreads: [],
      reviews: [],
      issueComments: [],
    },
    ...storyCallbacks,
  },
};

export const OnlyIssueComments: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      reviewThreads: [],
      reviews: [],
      issueComments: [issueCommentOne, issueCommentTwo],
    },
    ...storyCallbacks,
  },
};

export const OnlyReviewThreads: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      reviewThreads: [threadOne, threadTwo],
      reviews: [],
      issueComments: [],
    },
    ...storyCallbacks,
  },
};

export const WithReviewSubmissions: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      reviewThreads: [],
      reviews: [reviewApproved, reviewChangesRequested],
      issueComments: [],
    },
    ...storyCallbacks,
  },
};

export const OutdatedReviewThread: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      reviewThreads: [{ ...threadOne, outdated: true }],
      reviews: [],
      issueComments: [],
    },
    ...storyCallbacks,
  },
};

export const NoBody: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: { ...baseData, pullRequest: { ...basePr, body: '' } },
    ...storyCallbacks,
  },
};

export const VeryLongTitle: Story = {
  args: {
    repoFullName: 'loro-dev/very-long-org-name-that-will-wrap',
    prNumber: 4242,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: {
        ...basePr,
        number: 4242,
        title:
          'refactor(components, shared, cli): overhaul the pull-request tab UX with a split merge button, inline permission banner, comment avatars, and a full-screen mobile drawer that deep-links via ?pr=<number>',
      },
    },
    ...storyCallbacks,
  },
};

export const GhostAuthor: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: {
      ...baseData,
      pullRequest: { ...basePr, user: null },
      issueComments: [{ ...issueCommentOne, user: null }],
    },
    ...storyCallbacks,
  },
};

export const Refreshing: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    isRefreshing: true,
    ...storyCallbacks,
  },
};

export const PostingComment: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    isPostingComment: true,
    ...storyCallbacks,
  },
};

export const MobileWithBackButton: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
    ...storyCallbacks,
    leadingSlot: (
      <button type="button" {...stylex.props(prStory.back)} aria-label="Back">
        <span aria-hidden>←</span>
      </button>
    ),
  },
  decorators: [
    (Story) => (
      <div {...stylex.props(prStory.phone)} style={{ maxWidth: '100vw' }}>
        <Story />
      </div>
    ),
  ],
};

/** A native phone's PR drawer owns its keyboard inset outside the workspace root. */
export const MobileNativeKeyboardDrawer: Story = {
  args: MobileWithBackButton.args,
  decorators: [
    (Story) => (
      <Drawer direction="right" open repositionInputs>
        <DrawerContent
          nativeKeyboardInset
          xstyle={drawerScene.fullPage}
          aria-describedby={undefined}
        >
          <DrawerTitle visuallyHidden>Pull request</DrawerTitle>
          <VaulDrawerBody topInset="0px">
            <Story />
          </VaulDrawerBody>
        </DrawerContent>
      </Drawer>
    ),
  ],
};

// Read-only (no callbacks) — useful to confirm the view still renders when
// the parent hasn't wired any action handlers yet.

export const ReadOnly: Story = {
  args: {
    repoFullName: 'loro-dev/lody',
    prNumber: 42,
    state: 'ready',
    data: baseData,
  },
};

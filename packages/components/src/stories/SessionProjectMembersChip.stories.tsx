import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { ProjectMemberId } from '@lody/shared';
import { SessionInfoBar } from '@/components/sessions/session-info-bar';
import { SessionProjectMembersChip } from '@/components/sessions/session-project-members-chip';
import type { SessionProjectMemberRow } from '@/lib/session-project-members';
const storyLayout = stylex.create({
  stack: {
    display: 'flex',
    'max-width': '100%',
    'flex-direction': 'column',
    padding: 'calc(var(--spacing) * 6)',
  },
  frame: {
    height: 'calc(var(--spacing) * 64)',
  },
});

const rows: SessionProjectMemberRow[] = [
  {
    id: 'web' as ProjectMemberId,
    path: 'web',
    kind: 'local',
    isSubmodule: false,
    depth: 0,
    repoFullName: 'acme/web',
    branch: 'lody/export-report',
    pr: { url: 'https://github.com/acme/web/pull/412', number: 412, status: 'open', ciState: 'f' },
  },
  {
    id: 'api' as ProjectMemberId,
    path: 'api',
    kind: 'github',
    isSubmodule: false,
    depth: 0,
    repoFullName: 'acme/api',
    branch: 'lody/export-report',
    pr: { url: 'https://github.com/acme/api/pull/88', number: 88, status: 'draft', ciState: 's' },
  },
  {
    id: 'proto' as ProjectMemberId,
    path: 'api/proto',
    kind: 'github',
    isSubmodule: true,
    depth: 1,
    repoFullName: 'acme/proto',
    branch: 'lody/export-report-proto',
  },
  {
    id: 'docs' as ProjectMemberId,
    path: 'docs',
    kind: 'local',
    isSubmodule: false,
    depth: 0,
    access: 'additional',
    localRootPath: '/Users/example/Projects/shop/documentation',
  },
];

const meta = {
  title: 'Sessions/SessionProjectMembersChip',
  component: SessionProjectMembersChip,
  args: {
    groupName: 'Shop',
    rows,
    onSelectMember: () => undefined,
    onOpenPullRequest: () => undefined,
    defaultOpen: true,
  },
  // The popover takes the width of the info bar it opens from, so the story
  // renders the real bar rather than the chip alone.
  render: (args) => (
    <div {...stylex.props(storyLayout.stack)} style={{ width: 720 }}>
      <div {...stylex.props(storyLayout.frame)} />
      <SessionInfoBar
        status={null}
        projectName="acme/web"
        branch="lody/export-report"
        diffStat={{ add: 212, del: 40 }}
        projectMembers={<SessionProjectMembersChip {...args} />}
      />
    </div>
  ),
} satisfies Meta<typeof SessionProjectMembersChip>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Failing and passing CI, an in-place folder, and a repository without a PR. */
export const Mixed: Story = {};

const pullRequests: Record<string, SessionProjectMemberRow['pr']> = {
  web: { url: 'https://github.com/acme/web/pull/412', number: 412, status: 'open', ciState: 'f' },
  api: { url: 'https://github.com/acme/api/pull/328', number: 328, status: 'draft', ciState: 's' },
};

/** Four sibling repositories on the same feature branch. */
export const Repositories: Story = {
  args: {
    groupName: 'Acme',
    rows: ['web', 'api', 'proto', 'docs'].map((id): SessionProjectMemberRow => ({
      id: id as ProjectMemberId,
      path: id,
      kind: 'github',
      isSubmodule: false,
      depth: 0,
      repoFullName: `acme/${id}`,
      branch: 'lody/export-report',
      pr: pullRequests[id],
    })),
  },
};

/** Nothing pushed yet: rows without a PR stay quiet, the summary counts zero. */
export const BeforeAnyPr: Story = {
  args: { rows: rows.map(({ pr: _pr, ...row }) => row) },
};

/** The selected repository is the one the context stage describes. */
export const Selected: Story = {
  args: { selectedMemberId: 'web' as ProjectMemberId },
};

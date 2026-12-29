import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { useState, type CSSProperties } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronLeft, X } from 'lucide-react';
import type { ProjectSkill, ProjectSkillScope } from '@lody/shared';
import {
  MobileProjectSkillsBody,
  type MobileProjectSkillsBodyProps,
} from '@/components/mobile/mobile-project-skills-sheet';
import { SkillDetailContent } from '@/components/settings/skill-detail';
import type { ProjectSkillResolvedGroup } from '@/hooks/use-project-skills';
const skillsStory = stylex.create({
  sheet: {
    position: 'absolute',
    inset: 0,
    zIndex: 10,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: 'hsl(var(--background) / 1)',
  },
});
const storyLayoutStylesStyles = stylex.create({
  frame: {
    height: 'calc(var(--spacing) * 5)',
    width: 'calc(var(--spacing) * 5)',
  },
});

const storyLayoutStyles = stylex.create({
  stack: {
    display: 'flex',
    'max-height': '88%',
    width: '100%',
    'flex-direction': 'column',
    overflow: 'hidden',
    'border-top-left-radius': 'var(--radius-2xl)',
    'border-top-right-radius': 'var(--radius-2xl)',
    'border-style': 'solid',
    'border-width': '1px',
    'border-color': 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    'background-color': 'hsl(var(--background) / 1)',
  },
  label: {
    'margin-inline': 'auto',
    'max-width': '68%',
    overflow: 'hidden',
    'text-overflow': 'ellipsis',
    'white-space': 'nowrap',
    'font-size': '0.95rem',
    'font-weight': 'var(--font-weight-semibold)',
    'letter-spacing': 'var(--tracking-tight)',
  },
});

const storyLayout = stylex.create({
  row: {
    display: 'flex',
    height: '760px',
    width: '390px',
    'align-items': 'flex-end',
    'justify-content': 'center',
    'background-color': 'color-mix(in oklab, var(--color-black) 30%, transparent)',
  },
  row2: {
    position: 'relative',
    display: 'flex',
    'flex-shrink': '0',
    'align-items': 'center',
    'padding-inline': 'calc(var(--spacing) * 4)',
    'padding-top': 'calc(var(--spacing) * 2)',
    'padding-bottom': 'calc(var(--spacing) * 2)',
  },
  overlay: {
    position: 'absolute',
    top: 'calc(var(--spacing) * 1.5)',
    left: 'calc(var(--spacing) * 2)',
    display: 'inline-flex',
    height: 'calc(var(--spacing) * 9)',
    width: 'calc(var(--spacing) * 9)',
    'align-items': 'center',
    'justify-content': 'center',
    'border-radius': 'calc(infinity * 1px)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  overlay2: {
    position: 'absolute',
    top: 'calc(var(--spacing) * 1.5)',
    right: 'calc(var(--spacing) * 3)',
    display: 'inline-flex',
    height: 'calc(var(--spacing) * 9)',
    width: 'calc(var(--spacing) * 9)',
    'align-items': 'center',
    'justify-content': 'center',
    'border-radius': 'calc(infinity * 1px)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  stack: {
    position: 'relative',
    display: 'flex',
    'min-height': 'calc(var(--spacing) * 0)',
    flex: '1',
    'flex-direction': 'column',
    overflow: 'hidden',
  },
  frame: {
    'min-height': 'calc(var(--spacing) * 0)',
    flex: '1',
    'overflow-y': 'auto',
    'padding-bottom': 'calc(var(--spacing) * 4)',
  },
  canvas: {
    flex: '1',
    'overflow-y': 'auto',
    'padding-inline': 'calc(var(--spacing) * 4)',
    'padding-top': 'calc(var(--spacing) * 1)',
    'padding-bottom': 'calc(var(--spacing) * 4)',
  },
});

const FETCHED_AT = new Date('2026-06-17T11:30:00Z').getTime() - 2 * 60 * 1000;

const LOADED_GROUPS: ProjectSkillResolvedGroup[] = [
  {
    scope: 'project',
    dir: '.agents/skills',
    registration: 'registered',
    truncated: false,
    skippedExternalSymlinks: 1,
    skills: [
      {
        id: '.agents/skills/code-review',
        name: 'code-review',
        description:
          'Review the current diff for correctness bugs and reuse / simplification cleanups.',
        version: '1.2.0',
        author: 'loro-dev',
        relativePath: '.agents/skills/code-review',
        isSymlink: false,
        content: [
          '## When to use',
          'Run this before opening a PR.',
          '1. Diff the branch against `main`.',
          '2. Flag **correctness** issues first.',
        ].join('\n'),
      },
      {
        id: '.agents/skills/deep-research',
        name: 'deep-research',
        description: 'Fan-out web searches, fetch sources, then synthesize a cited report.',
        version: '0.4.1',
        author: 'gstack',
        relativePath: '.agents/skills/deep-research',
        isSymlink: true,
      },
    ],
  },
  {
    scope: 'project',
    dir: '.claude/skills',
    registration: 'registered',
    truncated: false,
    skills: [
      {
        id: '.claude/skills/code-collab-debug',
        name: 'code-collab-debug',
        description: 'Diagnose and fix Lody Code Collab diff and turn-history issues.',
        version: '2.0.0',
        relativePath: '.claude/skills/code-collab-debug',
        isSymlink: true,
        symlinkTarget: '.agents/skills/code-collab-debug',
      },
    ],
  },
  {
    scope: 'global',
    dir: '~/.codex/skills',
    registration: 'registered',
    truncated: false,
    skills: [
      {
        id: '~/.codex/skills/pr-writer',
        name: 'pr-writer',
        description: 'Draft pull request summaries using the local user skill installed for Codex.',
        author: 'local-user',
        relativePath: '~/.codex/skills/pr-writer/SKILL.md',
        isSymlink: false,
      },
    ],
  },
  {
    scope: 'project',
    dir: '.windsurf/skills',
    registration: 'found',
    truncated: false,
    skills: [
      {
        id: '.windsurf/skills/konsta-ui',
        name: 'konsta-ui',
        description:
          'Guide to using Konsta UI for pixel-perfect iOS and Material Design components.',
        author: 'windsurf-team',
        relativePath: '.windsurf/skills/konsta-ui',
        isSymlink: false,
      },
    ],
  },
];

/* Renders the body inside a phone-width sheet shell + the same in-sheet detail
   slide-over the real sheet uses, so the Info-tap → detail → back flow is
   screenshot-verifiable without standing up the SWR hook. */
function SheetFrame({
  args,
  responsive = false,
  spacing,
}: {
  args: MobileProjectSkillsBodyProps;
  responsive?: boolean;
  spacing?: string;
}) {
  const [detail, setDetail] = useState<{ skill: ProjectSkill; scope: ProjectSkillScope } | null>(
    null
  );
  const [lastAction, setLastAction] = useState('Ready');
  const [refreshCount, setRefreshCount] = useState(0);
  return (
    <div
      {...stylex.props(storyLayout.row)}
      data-owned-skills-fixture={responsive ? '' : undefined}
      data-owned-skills-action={responsive ? lastAction : undefined}
      data-owned-skills-refresh-count={responsive ? refreshCount : undefined}
      style={
        responsive
          ? ({ width: 'min(390px, 100vw)', '--spacing': spacing } as CSSProperties)
          : undefined
      }
    >
      <div {...stylex.props(storyLayoutStyles.stack)}>
        <header {...stylex.props(storyLayout.row2)}>
          {detail ? (
            <button
              type="button"
              onClick={() => setDetail(null)}
              {...stylex.props(storyLayout.overlay)}
            >
              <ChevronLeft {...stylex.props(storyLayoutStylesStyles.frame)} strokeWidth={1.8} />
            </button>
          ) : null}
          <span {...stylex.props(storyLayoutStyles.label)}>
            {detail ? detail.skill.name : 'Skills'}
          </span>
          <span {...stylex.props(storyLayout.overlay2)}>
            <X {...stylex.props(storyLayoutStylesStyles.frame)} strokeWidth={1.8} />
          </span>
        </header>
        <div {...stylex.props(storyLayout.stack)}>
          <div {...stylex.props(storyLayout.frame)}>
            <MobileProjectSkillsBody
              {...args}
              onRefresh={
                responsive
                  ? () => {
                      args.onRefresh();
                      setLastAction('Refresh');
                      setRefreshCount((count) => count + 1);
                    }
                  : args.onRefresh
              }
              onViewDetail={(skill, scope) => {
                setDetail({ skill, scope });
                if (responsive) setLastAction(`Detail ${skill.id}`);
              }}
            />
          </div>
          <AnimatePresence>
            {detail ? (
              <motion.div
                key="detail"
                initial={{ x: '100%' }}
                animate={{ x: 0 }}
                exit={{ x: '100%' }}
                transition={{ duration: 0.25, ease: [0.32, 0.72, 0, 1] }}
                {...stylex.props(skillsStory.sheet)}
              >
                <div className={cn(stylex.props(storyLayout.canvas).className, 'scrollbar-pro')}>
                  <SkillDetailContent skill={detail.skill} scope={detail.scope} />
                </div>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: 'Mobile/MobileProjectSkills',
  component: MobileProjectSkillsBody,
  parameters: { layout: 'fullscreen' },
  render: (args: MobileProjectSkillsBodyProps) => <SheetFrame args={args} />,
} satisfies Meta<typeof MobileProjectSkillsBody>;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

export const Loaded: Story = {
  args: {
    status: 'ready',
    groups: LOADED_GROUPS,
    stale: false,
    fetchedAt: FETCHED_AT,
    onRefresh: noop,
  },
};

export const Refreshing: Story = {
  args: {
    status: 'refreshing',
    groups: LOADED_GROUPS,
    stale: false,
    fetchedAt: FETCHED_AT,
    onRefresh: noop,
  },
};

export const StaleAfterFailedRefresh: Story = {
  args: {
    status: 'error',
    groups: LOADED_GROUPS,
    stale: true,
    error: 'The host machine is offline.',
    fetchedAt: FETCHED_AT,
    onRefresh: noop,
  },
};

export const Loading: Story = {
  args: { status: 'loading', groups: [], stale: false, onRefresh: noop },
};

export const Empty: Story = {
  args: { status: 'ready', groups: [], stale: false, fetchedAt: FETCHED_AT, onRefresh: noop },
};

export const ErrorNoData: Story = {
  args: {
    status: 'error',
    groups: [],
    stale: false,
    error: 'Failed to reach the GitHub API (rate limited).',
    onRefresh: noop,
  },
};

const LONG_GROUPS: ProjectSkillResolvedGroup[] = [
  {
    ...LOADED_GROUPS[0]!,
    skills: [
      {
        ...LOADED_GROUPS[0]!.skills[0]!,
        description:
          'Review a synthetic change while preserving layout, keyboard focus, local theme values and long descriptions. '.repeat(
            4
          ),
      },
      {
        ...LOADED_GROUPS[0]!.skills[1]!,
        description: '中文描述边界：长段落保持两行截断，作者与路径应继续显示。'.repeat(8),
      },
    ],
  },
];

const ownedArgs: MobileProjectSkillsBodyProps = {
  status: 'ready',
  groups: LONG_GROUPS,
  stale: false,
  onRefresh: noop,
};

export const LongDescription: Story = {
  args: ownedArgs,
  render: (args) => <SheetFrame args={args} responsive />,
};

export const AbsentDescription: Story = {
  args: {
    ...ownedArgs,
    groups: LONG_GROUPS.map((group) => ({
      ...group,
      skills: group.skills.map((skill) => ({ ...skill, description: undefined })),
    })),
  },
  render: (args) => <SheetFrame args={args} responsive />,
};

export const SubtreeSpacing: Story = {
  args: { ...ownedArgs, status: 'refreshing' },
  render: (args) => <SheetFrame args={args} responsive spacing="0.3125rem" />,
};

export const OwnedLoading: Story = {
  args: { ...ownedArgs, status: 'loading', groups: [] },
  render: (args) => <SheetFrame args={args} responsive />,
};

export const GitHubSkillsLockfile: Story = {
  args: {
    status: 'ready',
    stale: false,
    fetchedAt: FETCHED_AT,
    onRefresh: noop,
    onOpenWorktreeSetup: noop,
    groups: [
      {
        scope: 'project',
        dir: 'skills-lock.json',
        sourceKind: 'lockfile',
        registration: 'found',
        truncated: false,
        skills: [
          {
            id: 'skills-lock.json/open-code-review',
            name: 'open-code-review',
            relativePath: 'skills/open-code-review/SKILL.md',
            isSymlink: false,
            lockfile: {
              source: 'acme-org/open-code-review',
              sourceType: 'github',
              ref: 'v1.14.5',
              commit: 'de86a3b8461833376ede9c1ad03cf267d9056432',
              skillPath: 'skills/open-code-review/SKILL.md',
            },
          },
          {
            id: 'skills-lock.json/workspace-mcp',
            name: 'workspace-mcp',
            description: 'Inspect local repository status and run structured workspace queries.',
            version: '1.1.0',
            author: 'acme-platform',
            relativePath: 'skills/workspace-mcp/SKILL.md',
            isSymlink: false,
            content: '## Overview\nUse this skill to query workspace status.',
            lockfile: {
              source: './skills',
              sourceType: 'local',
            },
          },
        ],
      },
    ],
  },
};

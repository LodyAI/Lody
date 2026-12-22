import { field } from '@lody/ui/field/field.tokens.stylex';
import * as React from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Mention, MentionInput } from '@/ui/mention';
import { getComposerMentionChip } from '@/components/mentions/mention-chips';
import { mentionSurface } from '@/ui/mention/mention-surface';
import type { Mention as MentionRange } from '@/ui/mention/mention-root';
import type { AgentRoleMentionItem } from '@/components/mentions/mention-agent-role-source';
import {
  MentionTwoLevelMenu,
  MentionTwoLevelMenuBody,
} from '@/components/mentions/mention-two-level-menu';
import {
  getMentionViewCandidates,
  selectMentionMenuView,
  toAgentRoleCandidate,
  toCommandCandidate,
  toFileCandidate,
  toIssuePrCandidate,
  toSkillCandidate,
  type MentionCandidate,
  type MentionCategory,
} from '@/components/mentions/mention-registry';
import {
  AGENT_ROLE_VERSION,
  type AgentConfigId,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
} from '@lody/shared';

const sessionRendering = stylex.create({
  frame: {
    backgroundColor: 'hsl(var(--input) / 1)',
    color: 'hsl(var(--foreground) / 1)',
    padding: 'calc(var(--spacing) * 4)',
  },
  input: {
    width: '100%',
    resize: 'none',
    padding: 'calc(var(--spacing) * 2)',
    fontSize: 'var(--text-base)',
    lineHeight: 'calc(var(--spacing) * 6)',
  },
});

/* The menu body only renders inside a <Mention> root (its rows read the mention
   context). The harness mounts a forced-open root over a small textarea and
   renders the body directly, so every level and state is screenshot-verifiable
   without floating-ui placement noise or a live composer + project.

   Candidates come from the real registry mappers, so a story breaks if the
   insert-text or detail mapping drifts. */

const menuStory = stylex.create({
  frame: { height: 460, width: 760, padding: 'calc(var(--spacing) * 6)' },
  narrow: { width: 320, padding: 'calc(var(--spacing) * 3)' },
  input: {
    width: '100%',
    borderRadius: 'var(--radius-md)',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--input-border) / 1)',
    backgroundColor: 'hsl(var(--input) / 1)',
    padding: 'calc(var(--spacing) * 2)',
  },
});
const SKILL_LABELS = {
  author: 'Author',
  path: 'Path',
  linksTo: 'Links to',
  symlink: 'symlink',
  scope: { project: 'Project', global: 'Global', system: 'System' },
};

const FILES: MentionCandidate[] = [
  toFileCandidate({
    kind: 'dir',
    path: 'src/components/mentions',
    token: 'src/components/mentions/',
  }),
  toFileCandidate({
    kind: 'file',
    path: 'src/ui/mention/mention-root.tsx',
    token: 'src/ui/mention/mention-root.tsx',
  }),
  toFileCandidate({
    kind: 'file',
    path: 'src/components/mentions/mention-registry.ts',
    token: 'src/components/mentions/mention-registry.ts',
  }),
];

const ISSUES: MentionCandidate[] = [
  toIssuePrCandidate({
    number: 3312,
    title: 'Mention menu cannot be scrolled on mobile',
    type: 'issue',
    token: '#3312',
    label: '3312',
    searchableNumber: '3312',
  }),
  toIssuePrCandidate({
    number: 3298,
    title: 'Switching sessions janks the composer',
    type: 'issue',
    token: '#3298',
    label: '3298',
    searchableNumber: '3298',
  }),
];

const SKILLS: MentionCandidate[] = [
  toSkillCandidate(
    {
      token: 'code-collab-debug',
      dir: '.claude/skills',
      scope: 'project',
      skill: {
        id: 'a',
        name: 'Code Collab Debug',
        description:
          'Diagnose Code Collab diff, turn-history, All Changes, Loro frontiers and Streams bootstrap issues.',
        version: '1.2.0',
        author: 'loro-dev',
        relativePath: '.claude/skills/code-collab-debug/SKILL.md',
        isSymlink: false,
      },
    },
    SKILL_LABELS
  ),
  toSkillCandidate(
    {
      token: 'kill-ai-slop',
      dir: '~/.claude/skills',
      scope: 'global',
      skill: {
        id: 'b',
        name: 'Kill AI Slop',
        description: 'Find and remove the generic, machine-default tics of vibe-coded products.',
        relativePath: '~/.claude/skills/kill-ai-slop/SKILL.md',
        isSymlink: true,
        symlinkTarget: '~/dotfiles/skills/kill-ai-slop',
      },
    },
    SKILL_LABELS
  ),
];

/* A machine's system skills, as the desktop reads them from `~/.codex/skills/.system`:
   one long description, and paths under a directory every one of them shares. */
const SYSTEM_SKILL_NAMES = [
  'imagegen',
  'openai-docs',
  'plugin-creator',
  'review-agent',
  'skill-creator',
  'skill-installer',
];
const SYSTEM_SKILLS: MentionCandidate[] = SYSTEM_SKILL_NAMES.map((name, index) =>
  toSkillCandidate(
    {
      token: name,
      dir: '~/.codex/skills/.system',
      scope: 'system',
      skill: {
        id: `system-${index}`,
        name,
        description:
          index === 0
            ? 'Generate or edit raster images when the task benefits from AI-created bitmap visuals such as photos, illustrations, textures, sprites, mockups, or transparent-background cutouts. Use when Codex should create a brand-new image, transform an existing image, or derive visual variants from references, and the output should be a bitmap asset rather than repo-native code or vector. Do not use when the task is better handled by editing existing SVG/vector/code-native assets.'
            : `The ${name} system skill.`,
        relativePath: `~/.codex/skills/.system/${name}/SKILL.md`,
        isSymlink: false,
      },
    },
    SKILL_LABELS
  )
);

const ROLE_MACHINE = { name: 'Studio' };

const ROLE_AGENT_CONFIG = {
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
  name: 'Codex',
} as const;

const agentRole = (overrides: Partial<AgentRole>): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  id: 'role-1' as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'workspace',
  name: 'Code Reviewer',
  emoji: '🔍',
  machineId: 'machine-1' as MachineId,
  agentConfigId: 'config-1' as AgentConfigId,
  runConfig: { modelId: 'gpt-5.6-sol', configOptionValues: { reasoning_effort: 'high' } },
  revision: 2,
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});

/** A single-target Role's item: mentioned by its id, titled by its name. */
const roleItem = (item: Omit<AgentRoleMentionItem, 'value' | 'label'>): AgentRoleMentionItem => ({
  ...item,
  value: item.role.id,
  label: item.role.name,
});

const AGENT_ROLES: MentionCandidate[] = [
  toAgentRoleCandidate(
    roleItem({
      availability: { kind: 'available' },
      slug: 'Code-Reviewer',
      role: agentRole({
        // Long on purpose: the instruction scrolls inside its own block so the
        // pinned-value rows stay on screen.
        promptPrefix: [
          'Review the diff for correctness before style.',
          'Name the failure a reader could hit, with the input that triggers it.',
          'Prefer one concrete repro over three hedged observations.',
          'If the change is fine, say so in one line and stop.',
        ].join('\n'),
      }),
      machine: ROLE_MACHINE,
      agentConfig: ROLE_AGENT_CONFIG,
    })
  ),
  toAgentRoleCandidate(
    roleItem({
      availability: { kind: 'available' },
      slug: 'Release-Notes',
      role: agentRole({
        id: 'role-2' as AgentRoleId,
        name: 'Release Notes',
        emoji: '📝',
        visibility: 'private',
        runConfig: { modelId: 'gpt-5.6-luna' },
      }),
      machine: ROLE_MACHINE,
      agentConfig: ROLE_AGENT_CONFIG,
    })
  ),
];

const UNAVAILABLE_AGENT_ROLES: MentionCandidate[] = [
  ...AGENT_ROLES,
  toAgentRoleCandidate(
    roleItem({
      slug: 'Offline-Reviewer',
      role: agentRole({ id: 'offline-role' as AgentRoleId, name: 'Offline Reviewer' }),
      availability: { kind: 'unavailable', reason: 'machine_offline' },
    }),
    'Unavailable: its machine is offline'
  ),
  toAgentRoleCandidate(
    roleItem({
      slug: 'Loading-Reviewer',
      role: agentRole({ id: 'loading-role' as AgentRoleId, name: 'Loading Reviewer' }),
      availability: { kind: 'unknown' },
    }),
    'Checking availability…'
  ),
  toAgentRoleCandidate(
    roleItem({
      slug: 'Unreachable-Reviewer',
      role: agentRole({ id: 'unreachable-role' as AgentRoleId, name: 'Unreachable Reviewer' }),
      availability: { kind: 'unavailable', reason: 'machine_unknown' },
    }),
    'Unavailable: its machine is not available to you'
  ),
  toAgentRoleCandidate(
    roleItem({
      slug: 'Retired-Model-Reviewer',
      role: agentRole({ id: 'retired-model-role' as AgentRoleId, name: 'Retired Model Reviewer' }),
      availability: { kind: 'unavailable', reason: 'model_unavailable' },
    }),
    'Unavailable: its agent no longer offers the saved model. Edit this Role to pick another'
  ),
];

const COMMANDS: MentionCandidate[] = [
  toCommandCandidate({ name: 'review', description: 'Review the changes on this branch' }),
  toCommandCandidate({ name: 'compact', description: 'Compact the conversation context' }),
];

/** Session times are shown against the page's clock, so the fixture is relative to it. */
const STORY_NOW = Date.now();

const SESSION_CANDIDATES: MentionCandidate[] = [
  {
    value: 'session-current',
    label: 'current-parser-work',
    insertText: '@current-parser-work',
    kind: 'session',
    icon: 'session',
    title: 'Current parser work',
    activityAt: STORY_NOW - 12 * 60_000,
  },
  {
    value: 'session-other',
    label: 'other-project-work',
    insertText: '@other-project-work',
    kind: 'session',
    icon: 'session',
    title: 'Other project work',
    activityAt: STORY_NOW - 3 * 24 * 60 * 60_000,
  },
];

function category(
  id: MentionCategory['id'],
  namespace: string,
  label: string,
  icon: MentionCategory['icon'],
  candidates: MentionCandidate[],
  overrides?: Partial<MentionCategory>
): MentionCategory {
  return {
    id,
    namespace,
    label,
    icon,
    status: 'ready',
    getCandidates: (term) =>
      candidates.filter((candidate) =>
        `${candidate.title} ${candidate.label}`.toLowerCase().includes(term.toLowerCase())
      ),
    ...overrides,
  };
}

const CATEGORIES: MentionCategory[] = [
  category('file', 'file', 'Files', 'file', FILES),
  category('issue', 'issue', 'Issues', 'issue', ISSUES),
  category('pr', 'pr', 'Pull Requests', 'pr', []),
  category('skill', 'skill', 'Skills', 'skill', SKILLS, { directTrigger: '$', hasDetail: true }),
  category('agent_role', 'role', 'Agent Roles', 'agent_role', AGENT_ROLES, { hasDetail: true }),
  category('session', 'session', 'Sessions', 'session', SESSION_CANDIDATES),
  category('command', 'cmd', 'Commands', 'command', COMMANDS, { directTrigger: '/' }),
];

/* The real menu surface, laid out where floating-ui would put it. */
const harness = stylex.create({
  menu: { width: 'max-content', maxWidth: '100%', marginTop: '8px' },
  menuWithDetail: { width: 'min(536px, 100%)' },
  /* A window-sized page with the composer at its foot, as on the home screen. */
  floatingPage: {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'flex-end',
    minHeight: 'max(500px, 100dvh)',
    width: 'min(900px, 100%)',
    paddingBlock: '24px',
    paddingInline: 'clamp(16px, 13.33vw, 120px)',
    boxSizing: 'border-box',
  },
  floatingPageTop: { justifyContent: 'flex-start' },
  /* The composer's frame: its chip row over its box, as `ChatComposer` lays them out. */
  composerFrame: { display: 'flex', flexDirection: 'column', gap: '8px' },
  chipRow: { display: 'flex', alignItems: 'center', gap: '4px' },
});

type HarnessProps = {
  /** Text after `@`, exactly what the composer would hold. */
  search: string;
  categories?: MentionCategory[];
  /** Desktop shows a side panel for the highlighted candidate; mobile does not. */
  withDetail?: boolean;
  /** Constrains the menu to a mobile-composer-sized surface. */
  narrow?: boolean;
};

function Harness({ search, categories = CATEGORIES, withDetail = true, narrow }: HarnessProps) {
  const view = selectMentionMenuView(categories, search);
  const candidates = getMentionViewCandidates(view);
  const detail = withDetail ? (candidates[0]?.detail ?? null) : null;
  const inputValue = `@${search}`;

  return (
    <div {...stylex.props(menuStory.frame, narrow && menuStory.narrow)}>
      <Mention
        open
        triggers={['@']}
        trigger="@"
        inputValue={inputValue}
        onInputValueChange={() => {}}
        mentions={[]}
        onMentionsChange={() => {}}
        value={[]}
        onValueChange={() => {}}
        onFilter={(options) => options}
        autoCloseOnEmpty={false}
      >
        <MentionInput
          value={inputValue}
          onChange={() => {}}
          xstyle={menuStory.input}
          aria-label="composer"
        />
        <div
          {...stylex.props(
            mentionSurface.surface,
            harness.menu,
            detail != null && harness.menuWithDetail
          )}
        >
          <MentionTwoLevelMenuBody view={view} onBack={() => {}} showBack detail={detail} />
        </div>
      </Mention>
    </div>
  );
}

function SessionScopeHarness({
  initialScope,
  currentProjectEmpty = false,
  narrow = false,
}: {
  initialScope: 'current' | 'all';
  currentProjectEmpty?: boolean;
  narrow?: boolean;
}) {
  const [scope, setScope] = React.useState(initialScope);
  const candidates =
    scope === 'all'
      ? currentProjectEmpty
        ? SESSION_CANDIDATES.slice(1)
        : SESSION_CANDIDATES
      : currentProjectEmpty
        ? []
        : SESSION_CANDIDATES.slice(0, 1);
  const sessionCategory = category('session', 'session', 'Sessions', 'session', candidates, {
    header: {
      ariaLabel: 'Session project scope',
      options: [
        {
          label: 'Current project',
          selected: scope === 'current',
          onSelect: () => setScope('current'),
        },
        {
          label: 'All projects',
          selected: scope === 'all',
          onSelect: () => setScope('all'),
        },
      ],
    },
    emptyState:
      scope === 'current' && currentProjectEmpty
        ? {
            message: 'There are no other sessions in the current project.',
            action: {
              label: 'View all projects',
              ariaLabel: 'Show sessions from all projects',
              onAction: () => setScope('all'),
            },
          }
        : undefined,
  });

  return (
    <Harness search="session:" categories={[sessionCategory]} withDetail={false} narrow={narrow} />
  );
}

const FLOATING_CATEGORIES: MentionCategory[] = CATEGORIES.map((entry) =>
  entry.id === 'skill'
    ? category('skill', 'skill', 'Skills', 'skill', [...SYSTEM_SKILLS, ...SKILLS], {
        directTrigger: '$',
        hasDetail: true,
      })
    : entry
);

/**
 * Type `@`, `$` or `/` in a framed editor. The frame variant exercises an
 * explicit fixed anchor; caret variants cover main and inline-editor placement.
 */
function FloatingHarness({
  atTop = false,
  mainComposer = false,
  menuSide,
  preparedShortcut = false,
  categories = FLOATING_CATEGORIES,
}: {
  atTop?: boolean;
  mainComposer?: boolean;
  menuSide?: 'top' | 'bottom';
  preparedShortcut?: boolean;
  categories?: MentionCategory[];
}) {
  const [loading, setLoading] = React.useState(false);
  const shortcutCategories: MentionCategory[] = [
    category(
      'prompt_shortcut',
      'shortcut',
      'Prompt Shortcuts',
      'prompt_shortcut',
      [
        {
          value: 'prompt-shortcut:review',
          label: 'review',
          title: '/review',
          insertText: '/review',
          kind: 'prompt_shortcut',
          icon: 'prompt_shortcut',
          disabled: loading,
          onPrepare: async () => {
            setLoading(true);
            await Promise.resolve();
            setLoading(false);
            return { text: 'Review this change', mentions: [] };
          },
        },
      ],
      { directTrigger: '/' }
    ),
  ];
  const [value, setValue] = React.useState('');
  const [mentions, setMentions] = React.useState<MentionRange[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);
  return (
    <div {...stylex.props(harness.floatingPage, atTop && harness.floatingPageTop)}>
      <div data-mention-frame="" {...stylex.props(harness.composerFrame)}>
        <div {...stylex.props(harness.chipRow)}>
          <Button variant="secondary" size="mini">
            codex-happy
          </Button>
          <Button variant="secondary" size="mini">
            Choose project
          </Button>
        </div>
        <Mention
          triggers={['@', '$', '/']}
          autoCloseOnEmpty={false}
          inputValue={value}
          onInputValueChange={setValue}
          mentions={mentions}
          onMentionsChange={setMentions}
          value={selected}
          onValueChange={setSelected}
          onFilter={(options) => options}
        >
          <MentionInput
            value={value}
            onChange={() => {}}
            xstyle={menuStory.input}
            aria-label="composer"
            rows={3}
          />
          <MentionTwoLevelMenu
            categories={preparedShortcut ? shortcutCategories : categories}
            surface="unknown"
            anchor={mainComposer ? 'composer' : 'caret'}
            menuSide={menuSide ?? (mainComposer ? 'top' : 'bottom')}
          />
        </Mention>
      </div>
    </div>
  );
}

const LONG_PROSE =
  '对于DE的关于D1的问题，对其对我们的数学上的严谨性表示感谢，后，在两个证明里对应地修改了证明。（不用具体到如何进行证明的修改）在AE\n\n对于AE关于two-tier的意见，表示感谢，并且认可之前的写法可能会造成误解。例如，我们在abstract和introduction在命题之后的说明部分都进行了修改。\n'.repeat(
    3
  );

/**
 * A composer wired like the product one (chips, undo, click handling) that
 * publishes its owner state, so browser tests can assert what the composer
 * holds after real keyboard, pointer, clipboard and IME input.
 */
function EditorBehaviourHarness({
  initialValue = '',
  undoHistory = true,
}: {
  initialValue?: string;
  undoHistory?: boolean;
}) {
  const [value, setValue] = React.useState(initialValue);
  const [mentions, setMentions] = React.useState<MentionRange[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [clicked, setClicked] = React.useState<string | null>(null);
  return (
    <div {...stylex.props(harness.floatingPage)}>
      <div
        data-mention-frame=""
        data-testid="editor-frame"
        {...stylex.props(harness.composerFrame)}
      >
        <Mention
          triggers={['@', '$', '/', '#']}
          autoCloseOnEmpty={false}
          inputValue={value}
          onInputValueChange={setValue}
          mentions={mentions}
          onMentionsChange={setMentions}
          value={selected}
          onValueChange={setSelected}
          onFilter={(options) => options}
          getMentionChip={getComposerMentionChip}
          onMentionClick={(mention) => setClicked(mention.value)}
          undoHistory={undoHistory}
        >
          <MentionInput
            value={value}
            onChange={() => {}}
            aria-label="composer"
            placeholder="Message"
            rows={3}
            xstyle={mentionSceneStyles.input}
          />
          <MentionTwoLevelMenu
            categories={FLOATING_CATEGORIES}
            surface="unknown"
            anchor="caret"
            menuSide="bottom"
          />
        </Mention>
      </div>
      {/* The owner clearing its draft, as a composer does after a send. */}
      <button type="button" onClick={() => setValue('')}>
        Clear draft
      </button>
      <output data-testid="editor-state" hidden>
        {JSON.stringify({
          value,
          mentions: mentions.map(({ start, end, value: id, kind }) => ({
            start,
            end,
            value: id,
            kind,
          })),
          clicked,
        })}
      </output>
    </div>
  );
}

const meta = {
  title: 'Mentions/MentionTwoLevelMenu',
  component: Harness,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Harness>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `@` — the first level. */
export const Categories: Story = {
  args: { search: '' },
};

/** Real composer decorations with a synthetic mixed-language session reference. */
export const SessionMentionRendering: Story = {
  args: { search: '' },
  render: () => <SessionMentionRenderingHarness />,
};

function SessionMentionRenderingHarness() {
  const token = '@讨论-Sample-Agent-Renderer-输入框颜色与光标';
  const prefix = 'review 这里的改动 ';
  const [value, setValue] = React.useState(`${prefix}${token} 后续文字`);
  const [mentions, setMentions] = React.useState<MentionRange[]>([
    {
      start: prefix.length,
      end: prefix.length + token.length,
      value: 'sample-session',
      kind: 'session',
    },
  ]);
  return (
    <div {...stylex.props(sessionRendering.frame)} data-testid="session-mention-rendering">
      <Mention
        inputValue={value}
        onInputValueChange={setValue}
        mentions={mentions}
        onMentionsChange={setMentions}
        getMentionChip={getComposerMentionChip}
      >
        <MentionInput
          value={value}
          onChange={() => {}}
          aria-label="Message"
          placeholder="Message"
          rows={5}
          xstyle={sessionRendering.input}
        />
      </Mention>
    </div>
  );
}

/** `@mention` — one query answered across every category, Files first. */
export const AggregateSearch: Story = {
  args: { search: 'mention' },
};

/** `@issue:` — the second level, scoped to one category. */
export const IssueCategory: Story = {
  args: { search: 'issue:' },
};

export const SessionCurrentProject: Story = {
  args: { search: 'session:' },
  render: () => <SessionScopeHarness initialScope="current" />,
};

export const SessionAllProjects: Story = {
  args: { search: 'session:' },
  render: () => <SessionScopeHarness initialScope="all" />,
};

export const SessionCurrentProjectEmpty: Story = {
  args: { search: 'session:' },
  render: () => <SessionScopeHarness initialScope="current" currentProjectEmpty />,
};

export const SessionScopeNarrow: Story = {
  args: { search: 'session:' },
  render: () => <SessionScopeHarness initialScope="current" narrow />,
};

/** `@skill:` — the second level with the detail panel populated. */
export const SkillCategoryWithDetail: Story = {
  args: { search: 'skill:' },
};

/**
 * Six system skills: the description fills the space above the always-visible
 * path and truncates when full. The detail pane does not scroll.
 */
export const SkillCategorySystem: Story = {
  args: {
    search: 'skill:',
    categories: [category('skill', 'skill', 'Skills', 'skill', SYSTEM_SKILLS)],
  },
};

/** A taller list lets the description show more lines while keeping the path visible. */
export const SkillCategorySystemLongList: Story = {
  args: {
    search: 'skill:',
    categories: [
      category('skill', 'skill', 'Skills', 'skill', [
        ...SYSTEM_SKILLS,
        ...Array.from({ length: 10 }, (_, index) => ({
          ...SYSTEM_SKILLS[1],
          value: `fixture-skill-${index + 1}`,
          label: `fixture-skill-${index + 1}`,
          title: `fixture-skill-${index + 1}`,
        })),
      ]),
    ],
  },
};

/** `@skill:zz` — a term that names no skill says so rather than keep the list. */
export const SkillNoMatch: Story = {
  args: { search: 'skill:zz' },
};

/** The same level on mobile, where the docked strip stays list-only. */
export const SkillCategoryMobile: Story = {
  args: { search: 'skill:', withDetail: false },
};

/** `@cmd:` — commands, which replace the whole prompt when committed. */
/** `@role:` — the instruction is shown, capped and scrollable, above the rows. */
export const AgentRoleCategoryWithDetail: Story = {
  args: { search: 'role:', withDetail: true },
};

/** A Role with no instruction: the pane is rows only, no empty block. */
export const AgentRoleWithoutPrompt: Story = {
  args: { search: 'role:Release', withDetail: true },
};

export const CommandCategory: Story = {
  args: { search: 'cmd:' },
};

export const CategoryLoading: Story = {
  args: {
    search: 'issue:',
    categories: CATEGORIES.map((entry) =>
      entry.id === 'issue'
        ? { ...entry, status: 'loading' as const, getCandidates: () => [] }
        : entry
    ),
  },
};

export const CategoryError: Story = {
  args: {
    search: 'issue:',
    categories: CATEGORIES.map((entry) =>
      entry.id === 'issue'
        ? {
            ...entry,
            status: 'error' as const,
            message: 'Failed to load issues and PRs.',
            getCandidates: () => [],
          }
        : entry
    ),
  },
};

/** `@op` with a full list while Issues and PRs fail: each wrapped error keeps its own height. */
export const AggregateSearchSourceError: Story = {
  args: {
    search: 'op',
    narrow: true,
    categories: [
      category(
        'file',
        'file',
        'Files',
        'file',
        Array.from({ length: 4 }, (_, index) =>
          toFileCandidate({
            kind: 'file',
            path: `apps/desktop-setup-notes-${index}/op.ts`,
            token: `apps/desktop-setup-notes-${index}/op.ts`,
          })
        )
      ),
      category(
        'command',
        'cmd',
        'Commands',
        'command',
        ['output-style', 'computer-use', 'compact-op', 'open-pr'].map((name) =>
          toCommandCandidate({ name, description: `Run ${name}` })
        ),
        { directTrigger: '/' }
      ),
      ...(['issue', 'pr'] as const).map((type) =>
        category(type, type, type === 'issue' ? 'Issues' : 'Pull Requests', type, [], {
          status: 'error' as const,
          message:
            'GitHub could not list issues for "example/example-repository-with-a-long-name". Check the integration in Settings → Integrations and try again.',
        })
      ),
    ],
  },
};

/** A very large repo: the file list is truncated and says so. */
export const FileCategoryTruncated: Story = {
  args: {
    search: 'file:',
    categories: CATEGORIES.map((entry) =>
      entry.id === 'file'
        ? {
            ...entry,
            notice: 'Repo is very large; GitHub returned a truncated file list.',
          }
        : entry
    ),
  },
};

/** Nothing matched anywhere. */
export const NoResults: Story = {
  args: { search: 'zzzz' },
};

export const AgentRoleAvailability: Story = {
  args: {
    search: 'role:',
    withDetail: false,
    categories: [
      category('agent_role', 'role', 'Agent Roles', 'agent_role', UNAVAILABLE_AGENT_ROLES),
    ],
  },
};

export const AgentRoleAvailabilityNarrow: Story = {
  args: { ...AgentRoleAvailability.args, narrow: true },
};

/** The inline editor's caret menu at the page's foot. */
export const FloatingInComposer: Story = {
  args: { search: '' },
  render: () => <FloatingHarness />,
};

/** The explicit frame-anchor alternative keeps its menu above the whole frame. */
export const MainComposerAboveFrame: Story = {
  args: { search: '' },
  render: () => <FloatingHarness mainComposer />,
};

function AsyncLoadingHarness() {
  const [loaded, setLoaded] = React.useState<{ issue: boolean; skill: boolean }>({
    issue: false,
    skill: false,
  });
  const timersRef = React.useRef<number[]>([]);

  const clearTimers = React.useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  React.useEffect(() => clearTimers, [clearTimers]);

  const scheduleLoad = React.useCallback((key: 'issue' | 'skill') => {
    const id = window.setTimeout(() => {
      setLoaded((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    }, 650);
    timersRef.current.push(id);
  }, []);

  const categories = React.useMemo<MentionCategory[]>(
    () =>
      FLOATING_CATEGORIES.map((entry) => {
        if (entry.id === 'issue' && !loaded.issue) {
          return {
            ...entry,
            status: 'loading',
            activation: { sourceKey: 'issuePr', activate: () => scheduleLoad('issue') },
            getCandidates: () => [],
          };
        }
        if (entry.id === 'skill' && !loaded.skill) {
          return {
            ...entry,
            status: 'loading',
            activation: { sourceKey: 'skill', activate: () => scheduleLoad('skill') },
            getCandidates: () => [],
          };
        }
        return entry;
      }),
    [loaded.issue, loaded.skill, scheduleLoad]
  );

  const [value, setValue] = React.useState('');
  const [mentions, setMentions] = React.useState<MentionRange[]>([]);
  const [selected, setSelected] = React.useState<string[]>([]);

  return (
    <div {...stylex.props(harness.floatingPage)}>
      <div data-mention-frame="" {...stylex.props(harness.composerFrame)}>
        <div {...stylex.props(harness.chipRow)}>
          <Button
            variant="secondary"
            size="mini"
            onClick={() => {
              clearTimers();
              setLoaded({ issue: false, skill: false });
            }}
          >
            Reset loading
          </Button>
          <Button variant="secondary" size="mini" disabled>
            Issues: {loaded.issue ? 'ready' : 'cold'} · Skills: {loaded.skill ? 'ready' : 'cold'}
          </Button>
        </div>
        <Mention
          triggers={['@', '$', '/']}
          autoCloseOnEmpty={false}
          inputValue={value}
          onInputValueChange={setValue}
          mentions={mentions}
          onMentionsChange={setMentions}
          value={selected}
          onValueChange={setSelected}
          onFilter={(options) => options}
        >
          <MentionInput
            value={value}
            onChange={() => {}}
            xstyle={menuStory.input}
            aria-label="composer"
            rows={3}
          />
          <MentionTwoLevelMenu
            categories={categories}
            surface="unknown"
            anchor="composer"
            menuSide="top"
          />
        </Mention>
      </div>
    </div>
  );
}

/** Simulates cold async loading for Issues (408px) and Skills (536px split frame). */
export const MainComposerAsyncLoading: Story = {
  args: { search: '' },
  render: () => <AsyncLoadingHarness />,
};

/** The main composer's top caret menu with a full Role catalog and varied prompts. */
export const MainComposerRoleCatalogAtCaret: Story = {
  args: { search: '' },
  render: () => (
    <FloatingHarness
      menuSide="top"
      categories={[
        category('agent_role', 'role', 'Agent Roles', 'agent_role', [
          ...AGENT_ROLES,
          ...Array.from({ length: 18 }, (_, index) =>
            toAgentRoleCandidate(
              roleItem({
                availability: { kind: 'available' },
                slug: `Reviewer-${index + 1}`,
                role: agentRole({
                  id: `catalog-role-${index}` as AgentRoleId,
                  name: `Reviewer ${index + 1}`,
                  promptPrefix: index % 2 ? 'Review this change.\n'.repeat(40) : undefined,
                }),
                machine: ROLE_MACHINE,
                agentConfig: ROLE_AGENT_CONFIG,
              })
            )
          ),
          ...UNAVAILABLE_AGENT_ROLES.slice(2),
        ]),
      ]}
    />
  ),
};

/** Search `@review`: Roles lead, then cross-source matches; hover previews details. */
export const MainComposerAggregateRoles: Story = {
  args: { search: '' },
  render: () => (
    <FloatingHarness
      mainComposer
      categories={[
        category(
          'file',
          'file',
          'Files',
          'file',
          Array.from({ length: 4 }, (_, index) =>
            toFileCandidate({
              kind: 'file',
              path: `src/review-${index}.ts`,
              token: `src/review-${index}.ts`,
            })
          )
        ),
        ...(['issue', 'pr'] as const).map((type) =>
          category(
            type,
            type,
            type === 'issue' ? 'Issues' : 'Pull Requests',
            type,
            Array.from({ length: 4 }, (_, index) =>
              toIssuePrCandidate({
                number: index + (type === 'issue' ? 1 : 101),
                title: `Review ${type} ${index}`,
                type,
                token: `#${index + (type === 'issue' ? 1 : 101)}`,
                label: String(index),
                searchableNumber: String(index),
              })
            )
          )
        ),
        category('agent_role', 'role', 'Agent Roles', 'agent_role', AGENT_ROLES),
      ]}
    />
  ),
};

/** The caret editor at the top of the page: the popup stays with the caret. */
export const FloatingComposerAtTop: Story = {
  args: { search: '' },
  render: () => <FloatingHarness atTop />,
};

export const PreparedShortcut: Story = {
  args: { search: '' },
  render: () => <FloatingHarness mainComposer preparedShortcut />,
};

/** Behaviour harness: an empty product-wired composer. */
export const EditorBehaviour: Story = {
  args: { search: '' },
  render: () => <EditorBehaviourHarness />,
};

/** Behaviour harness holding long mixed-script prose that overflows its three rows. */
export const EditorOverflow: Story = {
  args: { search: '' },
  render: () => <EditorBehaviourHarness initialValue={LONG_PROSE} />,
};

/** Behaviour harness with the editor's own undo, as a composer without quotes uses. */
export const EditorBehaviourEditorUndo: Story = {
  args: { search: '' },
  render: () => <EditorBehaviourHarness undoHistory={false} />,
};

/**
 * A Role on three machines is three rows, one per machine: picking a row picks
 * where it runs. The alias replaces `name · machine`; an offline machine's row
 * stays listed but cannot be chosen.
 */
const MULTI_MACHINE_ROLE = agentRole({
  id: 'multi-role' as AgentRoleId,
  name: 'Code Reviewer',
  promptPrefix: 'Review the diff for correctness before style.',
});
const multiMachineRoleItem = (
  machineId: string,
  machineName: string,
  alias?: string,
  online = true
) =>
  toAgentRoleCandidate(
    {
      availability: online
        ? { kind: 'available' }
        : { kind: 'unavailable', reason: 'machine_offline' },
      slug: alias ?? `Code-Reviewer-${machineName.replace(/\s+/g, '-')}`,
      value: `${MULTI_MACHINE_ROLE.id}@${machineId}`,
      label: alias ?? `${MULTI_MACHINE_ROLE.name} · ${machineName}`,
      role: { ...MULTI_MACHINE_ROLE, machineId: machineId as MachineId },
      machine: { name: machineName },
      agentConfig: ROLE_AGENT_CONFIG,
    },
    online ? undefined : 'Unavailable: its machine is offline'
  );
export const AgentRoleOnSeveralMachines: Story = {
  args: {
    search: 'role:',
    withDetail: true,
    categories: [
      category('agent_role', 'role', 'Agent Roles', 'agent_role', [
        multiMachineRoleItem('m-studio', 'Studio'),
        multiMachineRoleItem('m-build', 'Build box', 'Reviewer-CI'),
        multiMachineRoleItem('m-linux', 'Linux runner', undefined, false),
        ...AGENT_ROLES.slice(1),
      ]),
    ],
  },
};

const mentionSceneStyles = stylex.create({
  input: {
    width: '100%',
    resize: 'none',
    borderWidth: 0,
    borderRadius: field.radiusMedium,
    backgroundColor: field.background,
    color: field.value,
    boxShadow: field.well,
    padding: 'calc(var(--spacing) * 2)',
  },
});

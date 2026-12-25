import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import type { PromptShortcutIndexEntry } from '@lody/shared/prompt-shortcuts';

import {
  buildCommandCandidates,
  buildSkillCandidates,
  getMentionViewCandidates,
  selectMentionMenuView,
  selectMentionMenuViewForTrigger,
  type MentionCandidate,
  type MentionCategory,
} from '../src/components/mentions/mention-registry';

import { buildSkillMentionItems } from '../src/components/mentions/mention-skill-source';
import {
  compareSlashMatchRanks,
  rankSlashItems,
  rankSlashMatch,
} from '../src/lib/command-slash-search';
import {
  createShortcutDependencyResolver,
  selectPromptShortcutCandidates,
} from '../src/components/mentions/mention-prompt-shortcut-source';
import type { AgentRoleMentionItem } from '../src/components/mentions/mention-agent-role-source';

function makeCandidate(value: string): MentionCandidate {
  return {
    value,
    label: value,
    insertText: `@${value}`,
    kind: 'file',
    icon: 'file',
    title: value,
  };
}

function makeCategory(
  id: MentionCategory['id'],
  namespace: string,
  label: string,
  candidates: string[]
): MentionCategory & { getCandidates: ReturnType<typeof vi.fn> } {
  const getCandidates = vi.fn((term: string) =>
    candidates.filter((entry) => entry.includes(term)).map(makeCandidate)
  );
  return {
    id,
    namespace,
    label,
    icon: 'file',
    status: 'ready',
    getCandidates,
  };
}

function makeIssuePrSuggestion(number: number, type: 'issue' | 'pr', title: string) {
  return {
    number,
    title,
    type,
    token: `#${number}`,
    label: String(number),
    searchableNumber: String(number),
  };
}

describe('selectMentionMenuView', () => {
  it('ranks @ matches across sources with available Roles first and stable score ties', () => {
    const files = makeCategory('file', 'file', 'Files', ['src/review-notes.md', 'src/review.md']);
    const sessions = makeCategory('session', 'session', 'Sessions', [
      'review',
      'src/review-notes.md',
    ]);
    const roles = makeCategory('agent_role', 'role', 'Agent Roles', ['review-helper', 'review']);
    roles.getCandidates.mockImplementation(() => [
      { ...makeCandidate('review-helper'), kind: 'agent_role', icon: 'agent_role' },
      { ...makeCandidate('review'), value: 'offline', kind: 'agent_role', disabled: true },
    ]);

    for (const categories of [
      [files, sessions, roles],
      [sessions, roles, files],
    ]) {
      const view = selectMentionMenuView(categories, 'review');
      const values = getMentionViewCandidates(view).map((candidate) => candidate.value);
      expect(values[0]).toBe('review-helper');
      expect(values[1]).toBe('review');
      expect(values.at(-1)).toBe('offline');
      // A later source's exact match beats both file matches. Equal scores
      // retain source order rather than imposing another category priority.
      expect(values.filter((value) => value === 'src/review-notes.md')).toHaveLength(2);
      if (view.level !== 'aggregate') throw new Error('expected aggregate');
      expect(
        view.rankedCandidates
          ?.filter(({ candidate }) => candidate.value === 'src/review-notes.md')
          .map(({ category }) => category.id)
      ).toEqual(
        categories.filter(({ id }) => id === 'file' || id === 'session').map(({ id }) => id)
      );
    }
  });

  it('interleaves differently scored results within the same category', () => {
    const files = makeCategory('file', 'file', 'Files', ['review', 'src/a-review.md']);
    const sessions = makeCategory('session', 'session', 'Sessions', ['src/review.md']);
    const view = selectMentionMenuView([files, sessions], 'review');
    expect(getMentionViewCandidates(view).map(({ value }) => value)).toEqual([
      'review',
      'src/review.md',
      'src/a-review.md',
    ]);
  });

  it('keeps aggregate caps and bare @ lazy while namespaced searches retain source order', () => {
    const files = makeCategory('file', 'file', 'Files', ['src/review.md', 'review', 'reviewer']);
    selectMentionMenuView([files], '');
    expect(files.getCandidates).not.toHaveBeenCalled();
    const aggregate = selectMentionMenuView([files], 'review', { aggregateLimitPerCategory: 2 });
    expect(getMentionViewCandidates(aggregate).map(({ value }) => value)).toEqual([
      'review',
      'src/review.md',
    ]);
    const scoped = selectMentionMenuView([files], 'file:review');
    expect(getMentionViewCandidates(scoped).map(({ value }) => value)).toEqual([
      'src/review.md',
      'review',
      'reviewer',
    ]);
  });

  it.each(['/', '、'])('routes %s to commands and shortcuts only', (trigger) => {
    const command = makeCategory('command', 'command', 'Commands', []);
    command.directTrigger = '/';
    command.getCandidates = vi.fn((term: string) =>
      buildCommandCandidates([{ name: 'review', description: 'Review' }], term)
    );
    const shortcut = makeCategory('prompt_shortcut', 'shortcut', 'Shortcuts', ['review-template']);
    shortcut.directTrigger = '/';
    const file = makeCategory('file', 'file', 'Files', ['review.ts']);

    const view = selectMentionMenuViewForTrigger([command, shortcut, file], trigger, 'rev');
    if (view?.level !== 'aggregate') throw new Error('expected aggregate');
    expect(view.groups.map((group) => group.category.id)).toEqual(['command', 'prompt_shortcut']);
    expect(
      view.groups.flatMap((group) => group.candidates.map((candidate) => candidate.insertText))
    ).toEqual(['/review', '@review-template']);
  });

  it.each(['/', '、'])('ranks typed %s results across command sources', (trigger) => {
    const shortcut: MentionCategory = {
      id: 'prompt_shortcut',
      namespace: 'shortcut',
      directTrigger: '/',
      label: 'Prompt Shortcuts',
      icon: 'prompt_shortcut',
      status: 'ready',
      getCandidates: () =>
        ['create-intro-video', 'videoer', 'video'].map((name) => ({
          value: `prompt-shortcut:${name}`,
          label: name,
          insertText: `/${name}`,
          kind: 'prompt_shortcut' as const,
          icon: 'prompt_shortcut' as const,
          title: `/${name}`,
          disabled: name === 'video',
          slashRank: rankSlashMatch({ token: name }, 'video')!,
        })),
    };
    const command: MentionCategory = {
      id: 'command',
      namespace: 'cmd',
      directTrigger: '/',
      label: 'Agent Commands',
      icon: 'command',
      status: 'ready',
      getCandidates: (term, limit) =>
        buildCommandCandidates([{ name: 'video', description: 'Record a video' }], term, limit),
    };

    const view = selectMentionMenuViewForTrigger([shortcut, command], trigger, 'video');
    if (view?.level !== 'aggregate') throw new Error('expected aggregate');
    expect(getMentionViewCandidates(view).map((candidate) => candidate.insertText)).toEqual([
      '/video',
      '/videoer',
      '/create-intro-video',
      '/video',
    ]);

    const bare = selectMentionMenuViewForTrigger([shortcut, command], trigger, '');
    if (bare?.level !== 'aggregate') throw new Error('expected aggregate');
    expect(bare.rankedCandidates).toBeUndefined();
    expect(bare.groups.map((group) => group.category.id)).toEqual(['prompt_shortcut', 'command']);
  });
});

describe('skill category filtering', () => {
  // A machine's system skills: every path runs through `~/.codex/skills/.system`.
  const items = buildSkillMentionItems([
    {
      scope: 'system',
      dir: '~/.codex/skills/.system',
      skills: [
        'imagegen',
        'openai-docs',
        'plugin-creator',
        'review-agent',
        'skill-creator',
        'skill-installer',
      ].map((name) => ({
        id: name,
        name,
        relativePath: `~/.codex/skills/.system/${name}/SKILL.md`,
        isSymlink: false,
      })),
    },
  ]);
  const labels = {
    author: 'Author',
    path: 'Path',
    linksTo: 'Links to',
    symlink: 'symlink',
    scope: { project: 'Project', global: 'Global', system: 'System' },
  };
  const skills: MentionCategory = {
    id: 'skill',
    namespace: 'skill',
    directTrigger: '$',
    label: 'Skills',
    icon: 'skill',
    status: 'ready',
    getCandidates: (term, limit) => buildSkillCandidates(items, term, null, labels, limit),
  };

  it('answers a term that names no skill with no rows, not the whole list', () => {
    // `sy` is in `.system`, which every one of these paths shares.
    for (const view of [
      selectMentionMenuView([skills], 'skill:sy'),
      selectMentionMenuViewForTrigger([skills], '$', 'sy'),
    ]) {
      if (view?.level !== 'category') throw new Error('expected the skill level');
      expect(view.candidates).toEqual([]);
    }
  });

  it('matches the skill, not the skills directory around it', () => {
    const view = selectMentionMenuView([skills], 'skill:skill');
    if (view.level !== 'category') throw new Error('expected the skill level');
    expect(view.candidates.map((candidate) => candidate.title)).toEqual([
      'skill-creator',
      'skill-installer',
    ]);
  });
});

describe('Prompt Shortcut discovery', () => {
  const translate = ((_: string, fallback: string) => fallback) as TFunction;
  const context = { workspaceId: 'workspace-1', userId: 'user-1', scope: {} };

  function shortcut(
    slug: string,
    overrides: Partial<PromptShortcutIndexEntry> = {}
  ): PromptShortcutIndexEntry {
    return {
      v: 1,
      id: slug,
      workspaceId: context.workspaceId,
      ownerUserId: context.userId,
      name: slug,
      slug,
      scope: {},
      revision: 'revision-1',
      createdAt: 0,
      updatedAt: 0,
      bodyDocId: `body-${slug}`,
      dependencySummary: [],
      ...overrides,
    };
  }

  it('ranks visible, executable workspace shortcuts while retaining only an unavailable exact match', () => {
    const entries = [
      shortcut('create-intro-video'),
      shortcut('videoer'),
      shortcut('video-teammate', { ownerUserId: 'another-user' }),
      shortcut('video', { scope: { machineId: 'another-machine' } }),
      shortcut('video-remote', { scope: { machineId: 'another-machine' } }),
      shortcut('video-foreign', { workspaceId: 'another-workspace' }),
    ];

    const candidates = selectPromptShortcutCandidates({ entries, context }, 'VIDEO', translate);

    expect(candidates.map((candidate) => candidate.insertText)).toEqual([
      '/videoer',
      '/video-teammate',
      '/create-intro-video',
      '/video',
    ]);
    expect(candidates.map((candidate) => candidate.disabled)).toEqual([false, false, false, true]);
    expect(candidates[3]?.disabledReason).toBe('Requires a different machine.');
  });

  it('resolves shortcut mention dependencies across roles, files, issues/PRs and skills', () => {
    const makeRoleItem = (
      value: string,
      availability: AgentRoleMentionItem['availability']
    ): AgentRoleMentionItem => ({
      slug: value,
      value,
      label: value,
      role: {
        v: 1,
        id: value as never,
        ownerUserId: context.userId,
        visibility: 'workspace',
        name: value,
        machineId: 'machine-1' as never,
        agentConfigId: 'agent-1' as never,
        runConfig: {},
        createdAt: 0,
        updatedAt: 0,
        revision: 1,
      },
      availability,
    });

    const project = { kind: 'github' as const, repository: 'acme/app' };
    const scopedContext = {
      ...context,
      scope: { project, machineId: 'machine-1', providerKey: 'builtin:claude' },
    };
    const skillItems = buildSkillMentionItems([
      {
        scope: 'project',
        dir: '.claude/skills',
        skills: [
          {
            name: 'review',
            relativePath: '.claude/skills/review/SKILL.md',
            description: 'Review skill',
          },
        ],
      },
    ]);
    const entries = [
      shortcut('with-role', {
        dependencySummary: [{ kind: 'agent_role', agentRoleId: 'role-ready' }],
      }),
      shortcut('with-offline-role', {
        dependencySummary: [{ kind: 'agent_role', agentRoleId: 'role-offline' }],
      }),
      shortcut('with-missing-role', {
        dependencySummary: [{ kind: 'agent_role', agentRoleId: 'role-missing' }],
      }),
      shortcut('with-file', {
        scope: { project },
        dependencySummary: [{ kind: 'file', project, path: 'src/index.ts' }],
      }),
      shortcut('with-issue', {
        scope: { project },
        dependencySummary: [{ kind: 'issue', repository: 'acme/app', number: 42 }],
      }),
      shortcut('with-skill', {
        scope: { project, providerKey: 'builtin:claude' },
        dependencySummary: [
          {
            kind: 'skill',
            source: 'project',
            project,
            path: '.claude/skills/review/SKILL.md',
            compatibleProviders: ['builtin:claude'],
          },
        ],
      }),
    ];

    const resolveDependency = createShortcutDependencyResolver({
      enableFileMentions: true,
      enableIssueMentions: true,
      enableSkillMentions: true,
      skillStateStatus: 'idle',
      skillItems: [],
      agentRoleItems: [
        makeRoleItem('role-ready', { kind: 'available' }),
        makeRoleItem('role-offline', { kind: 'unavailable', reason: 'machine_offline' }),
      ],
      agentRolesSynced: true,
    });

    const visible = selectPromptShortcutCandidates(
      { entries, context: scopedContext, resolveDependency },
      '',
      translate
    );
    expect(visible.map((candidate) => candidate.label)).toEqual([
      'with-file',
      'with-issue',
      'with-role',
      'with-skill',
    ]);
    expect(visible.every((candidate) => !candidate.disabled)).toBe(true);

    const offlineExact = selectPromptShortcutCandidates(
      { entries, context: scopedContext, resolveDependency },
      'with-offline-role',
      translate
    );
    expect(offlineExact).toHaveLength(1);
    expect(offlineExact[0]?.disabled).toBe(true);
    expect(offlineExact[0]?.disabledReason).toBe('Required machine is offline.');

    const missingExact = selectPromptShortcutCandidates(
      { entries, context: scopedContext, resolveDependency },
      'with-missing-role',
      translate
    );
    expect(missingExact[0]?.disabled).toBe(true);
    expect(missingExact[0]?.disabledReason).toBe('A required reference is unavailable.');

    const unsyncedResolver = createShortcutDependencyResolver({
      enableFileMentions: true,
      enableIssueMentions: true,
      enableSkillMentions: true,
      agentRoleItems: [],
      agentRolesSynced: false,
    });
    const loadingRoleExact = selectPromptShortcutCandidates(
      { entries, context: scopedContext, resolveDependency: unsyncedResolver },
      'with-missing-role',
      translate
    );
    expect(loadingRoleExact[0]?.disabled).toBe(true);
    expect(loadingRoleExact[0]?.disabledReason).toBe('Checking availability…');

    const loadedSkillPresent = createShortcutDependencyResolver({
      enableFileMentions: true,
      enableIssueMentions: true,
      enableSkillMentions: true,
      skillStateStatus: 'ready',
      skillItems,
      allowedSkillDirs: new Set(['.claude/skills']),
      agentRoleItems: [],
    });
    expect(
      selectPromptShortcutCandidates(
        { entries, context: scopedContext, resolveDependency: loadedSkillPresent },
        'with-skill',
        translate
      )[0]?.disabled
    ).toBe(false);

    const loadedSkillGone = createShortcutDependencyResolver({
      enableFileMentions: true,
      enableIssueMentions: true,
      enableSkillMentions: true,
      skillStateStatus: 'ready',
      skillItems: [],
      allowedSkillDirs: new Set(['.claude/skills']),
      agentRoleItems: [],
    });
    expect(
      selectPromptShortcutCandidates(
        { entries, context: scopedContext, resolveDependency: loadedSkillGone },
        'with-skill',
        translate
      )[0]?.disabled
    ).toBe(true);
  });
});

it('keeps pending and failed sources visible in aggregate search without stale candidates', () => {
  const file = makeCategory('file', 'file', 'Files', []);
  for (const status of ['loading', 'error'] as const) {
    file.status = status;
    const view = selectMentionMenuView([file], 'composer');
    expect(view.level).toBe('aggregate');
    if (view.level !== 'aggregate') throw new Error('Expected aggregate search');
    expect(view.groups).toEqual([{ category: file, candidates: [] }]);
  }
  file.status = 'ready';
  const view = selectMentionMenuView([file], 'composer');
  expect(view.level === 'aggregate' && view.groups).toEqual([]);
});

describe('command-slash-search VS Code fuzzy matching', () => {
  it('matches loro-dev/loro with loroloro and prefers separator/consecutive matches over scattered subsequences', () => {
    const strong = rankSlashMatch({ token: 'loro-dev/loro' }, 'loroloro');
    const scattered = rankSlashMatch({ token: 'alxoxrxoxlxoxrxo' }, 'loroloro');
    const longer = rankSlashMatch({ token: 'loro-dev/loro-crdt' }, 'loroloro');

    expect(strong).not.toBeNull();
    expect(strong?.tier).toBe(4);
    expect(strong?.fuzzyScore).toBeGreaterThan(0);
    expect(scattered?.tier).toBe(4);
    expect(strong!.fuzzyScore).toBeGreaterThan(scattered!.fuzzyScore);
    expect(compareSlashMatchRanks(strong!, scattered!)).toBeLessThan(0);
    expect(compareSlashMatchRanks(strong!, longer!)).toBeLessThan(0);

    const ranked = rankSlashItems(
      ['alxoxrxoxlxoxrxo', 'loro-dev/loro-crdt', 'loro-dev/loro', 'unrelated/repo'],
      'loroloro',
      (token) => ({ token })
    );
    expect(ranked.map((entry) => entry.item)).toEqual([
      'loro-dev/loro',
      'loro-dev/loro-crdt',
      'alxoxrxoxlxoxrxo',
    ]);
  });

  it('preserves camelCase and exact-case bonuses via scoreFuzzy while keeping tier precedence', () => {
    const camel = rankSlashMatch({ token: 'NullPointerException' }, 'NPE');
    const flat = rankSlashMatch({ token: 'anapae' }, 'NPE');
    expect(camel?.tier).toBe(4);
    expect(flat?.tier).toBe(4);
    expect(camel!.fuzzyScore).toBeGreaterThan(flat!.fuzzyScore);
    expect(compareSlashMatchRanks(camel!, flat!)).toBeLessThan(0);

    const exact = rankSlashMatch({ token: 'loro' }, 'loro');
    const prefix = rankSlashMatch({ token: 'loro-dev/loro' }, 'loro');
    const wordPrefix = rankSlashMatch({ token: 'dev/loro' }, 'loro');
    const substring = rankSlashMatch({ token: 'my-aloro-repo' }, 'loro');
    const fuzzy = rankSlashMatch({ token: 'l-o-r-o' }, 'loro');
    expect([exact?.tier, prefix?.tier, wordPrefix?.tier, substring?.tier, fuzzy?.tier]).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });

  it('fuzzy-matches ACP commands with non-contiguous queries', () => {
    const candidates = buildCommandCandidates(
      [
        { name: 'compact', description: 'Compact conversation history' },
        { name: 'clear-cache', description: 'Clear local cache' },
        { name: 'status', description: 'Show status' },
      ],
      'cmpt'
    );
    expect(candidates.map((c) => c.insertText)).toEqual(['/compact']);
  });
});

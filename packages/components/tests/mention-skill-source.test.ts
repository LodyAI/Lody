import { describe, expect, it } from 'vitest';
import { applyTextRewrites, type ProjectSkill, type ProjectSkillGroup } from '@lody/shared';
import {
  buildSkillMentionItems,
  buildSkillMentionRewrites,
  getAllowedSkillMentionDirs,
  hasProjectSkillSource,
  mergeMentionSkillState,
  preparePastedSkillMentions,
  selectSkillMentionCandidates,
} from '../src/components/mentions/mention-skill-source';
import { resolveLinkedWorkspaceGitHubRepo } from '../src/lib/session-repo';

/** What the send path does with these rewrites, so the test asserts that. */
const expandInText = (
  text: string,
  items: Parameters<typeof buildSkillMentionRewrites>[1],
  allowedDirs: ReadonlySet<string> | null
) => applyTextRewrites(text, buildSkillMentionRewrites(text, items, allowedDirs)).text;

function skill(overrides: Partial<ProjectSkill> & { relativePath: string }): ProjectSkill {
  return {
    id: overrides.relativePath,
    name: overrides.name ?? 'skill',
    relativePath: overrides.relativePath,
    isSymlink: overrides.isSymlink ?? false,
    ...overrides,
  };
}

const GROUPS: ProjectSkillGroup[] = [
  {
    scope: 'project',
    dir: '.agents/skills',
    truncated: false,
    skills: [
      skill({ name: 'code-review', relativePath: '.agents/skills/code-review/SKILL.md' }),
      skill({ name: 'deep-research', relativePath: '.agents/skills/deep-research/SKILL.md' }),
    ],
  },
  {
    scope: 'project',
    dir: '.claude/skills',
    truncated: false,
    skills: [
      skill({ name: 'code-review', relativePath: '.claude/skills/code-review/SKILL.md' }),
      skill({ name: 'claude-only', relativePath: '.claude/skills/claude-only/SKILL.md' }),
    ],
  },
  {
    scope: 'project',
    dir: '.qwen/skills',
    truncated: false,
    skills: [skill({ name: 'qwen-only', relativePath: '.qwen/skills/qwen-only/SKILL.md' })],
  },
  {
    scope: 'global',
    dir: '~/.claude/skills',
    truncated: false,
    skills: [
      skill({ name: 'code-review', relativePath: '~/.claude/skills/code-review/SKILL.md' }),
      skill({
        name: 'global-only',
        relativePath: '~/.claude/skills/global-only/SKILL.md',
        absolutePath: '/home/user/.claude/skills/global-only/SKILL.md',
      }),
    ],
  },
];

describe('mergeMentionSkillState', () => {
  it('does not let an empty successful scope hide another scope failure', () => {
    expect(
      mergeMentionSkillState([
        { status: 'ready' },
        { status: 'error', error: 'Global skill scan failed' },
      ])
    ).toEqual({ status: 'error', error: 'Global skill scan failed' });
  });
});

describe('getAllowedSkillMentionDirs', () => {
  it('offers native Codex skills and selects the Magpie router from the bound profile', () => {
    const dir = '~/.codex/skills/magpie-skills';
    const absolutePath = '/home/test/.magpie/router/SKILL.md';
    const items = buildSkillMentionItems([
      {
        scope: 'global',
        dir: '~/.codex/skills',
        skills: [skill({ name: 'personal', relativePath: '~/.codex/skills/personal/SKILL.md' })],
      },
      {
        scope: 'global',
        dir,
        skills: [skill({ name: 'magpie-skills', relativePath: dir + '/SKILL.md', absolutePath })],
      },
    ]);
    const agent = { cliType: 'builtin', agentType: 'codex' } as const;
    const magpie = { ...agent, magpieGatewayUrl: 'http://127.0.0.1:3425' };
    const ordinary = getAllowedSkillMentionDirs(agent);
    expect(selectSkillMentionCandidates(items, '', ordinary).map((item) => item.token)).toEqual([
      'personal',
    ]);
    for (const binding of [magpie, { ...agent, accountKind: 'gateway' as const }]) {
      const allowed = getAllowedSkillMentionDirs(binding);
      expect(selectSkillMentionCandidates(items, '', allowed).map((item) => item.token)).toEqual([
        'magpie-skills',
        'personal',
      ]);
      expect(expandInText('$magpie-skills', items, allowed)).toBe(
        `use /magpie-skills [Skill Path](${absolutePath})`
      );
    }
    for (const other of [agent, { ...magpie, agentType: 'pi' }]) {
      const dirs = getAllowedSkillMentionDirs(other);
      expect(selectSkillMentionCandidates(items, 'magpie', dirs)).toEqual([]);
      expect(expandInText('$magpie-skills', items, dirs)).toBe('$magpie-skills');
    }
  });

  it('returns no whitelist for an unregistered agent type instead of an empty one', () => {
    // An empty-but-present whitelist filters every candidate out; `null` keeps
    // them. Custom agents get generated `custom-<uuid>` types.
    const allowed = getAllowedSkillMentionDirs({ cliType: 'custom', agentType: 'custom-2f1a' });
    expect(allowed).toBeNull();

    const items = buildSkillMentionItems(GROUPS);
    expect(selectSkillMentionCandidates(items, '', allowed).map((i) => i.token)).toEqual([
      'claude-only',
      'code-review',
      'deep-research',
      'global-only',
      'qwen-only',
    ]);
  });

  it('keeps an explicit empty whitelist for a registered agent that reads no skills', () => {
    const allowed = getAllowedSkillMentionDirs({ cliType: 'registry', agentType: 'deepagents' });
    expect(allowed).not.toBeNull();
    expect([...(allowed ?? [])]).toEqual([]);
    expect(selectSkillMentionCandidates(buildSkillMentionItems(GROUPS), '', allowed)).toEqual([]);
  });
});

describe('selectSkillMentionCandidates', () => {
  it('finds a translated skill by title, description or slug and still invokes its original name', () => {
    const catalog = buildSkillMentionItems([
      {
        dir: '.agents/skills',
        scope: 'project',
        skills: [
          skill({
            name: 'code-review',
            displayName: '代码审查',
            description: '发现逻辑错误',
            relativePath: '.agents/skills/review/SKILL.md',
          }),
        ],
      },
    ]);
    for (const term of ['审查', '逻辑', 'REVIEW']) {
      const match = selectSkillMentionCandidates(catalog, term, null);
      expect(match.map((row) => row.token)).toEqual(['code-review']);
      expect(expandInText('$code-review', match, null)).toBe(
        'use /code-review [Skill Path](.agents/skills/review/SKILL.md)'
      );
    }
  });

  const items = buildSkillMentionItems(GROUPS);

  it('filters to the selected provider directories', () => {
    // Claude provider → .claude/skills + ~/.claude/skills (not .agents/skills or .qwen/skills).
    const allowed = new Set(['.claude/skills', '~/.claude/skills']);
    const result = selectSkillMentionCandidates(items, '', allowed);
    const tokens = result.map((i) => i.token);
    expect(tokens).toContain('code-review');
    expect(tokens).not.toContain('deep-research');
    expect(tokens).toContain('claude-only');
    expect(tokens).toContain('global-only');
    expect(tokens).not.toContain('qwen-only');
  });

  it('offers Antigravity its config, shared ~/.agents, workspace and built-in skills but not other providers', () => {
    const groups: ProjectSkillGroup[] = [
      ...GROUPS,
      {
        scope: 'project',
        dir: '.agent/skills',
        truncated: false,
        skills: [
          skill({ name: 'workspace-agy', relativePath: '.agent/skills/workspace-agy/SKILL.md' }),
        ],
      },
      {
        scope: 'global',
        dir: '~/.gemini/config/skills',
        truncated: false,
        skills: [
          skill({ name: 'pr-writer', relativePath: '~/.gemini/config/skills/pr-writer/SKILL.md' }),
        ],
      },
      {
        scope: 'global',
        dir: '~/.agents/skills',
        truncated: false,
        skills: [
          skill({
            name: 'shared-agent-skill',
            relativePath: '~/.agents/skills/shared-agent-skill/SKILL.md',
          }),
        ],
      },
      {
        scope: 'system',
        dir: '~/.gemini/antigravity-cli/builtin/skills',
        truncated: false,
        skills: [
          skill({
            name: 'browser',
            relativePath: '~/.gemini/antigravity-cli/builtin/skills/browser/SKILL.md',
          }),
        ],
      },
    ];
    const allowed = getAllowedSkillMentionDirs({ cliType: 'builtin', agentType: 'antigravity' });
    const tokens = selectSkillMentionCandidates(buildSkillMentionItems(groups), '', allowed).map(
      (item) => item.token
    );
    expect(tokens.sort()).toEqual(
      [
        'browser',
        'code-review',
        'deep-research',
        'pr-writer',
        'shared-agent-skill',
        'workspace-agy',
      ].sort()
    );
  });

  it('includes global skill subdirectories under the selected provider root only', () => {
    const nestedItems = buildSkillMentionItems([
      ...GROUPS,
      {
        scope: 'global',
        dir: '~/.agents/skills/.system',
        truncated: false,
        skills: [
          skill({
            name: 'standard-system',
            relativePath: '~/.agents/skills/.system/standard-system/SKILL.md',
          }),
        ],
      },
      {
        scope: 'global',
        dir: '~/.agents/skills-extra',
        truncated: false,
        skills: [
          skill({
            name: 'standard-extra',
            relativePath: '~/.agents/skills-extra/standard-extra/SKILL.md',
          }),
        ],
      },
    ]);

    const result = selectSkillMentionCandidates(nestedItems, '', new Set(['~/.agents/skills']));
    const tokens = result.map((i) => i.token);
    expect(tokens).toContain('standard-system');
    expect(tokens).not.toContain('standard-extra');
  });

  it('prefers project skills over global duplicates', () => {
    const result = selectSkillMentionCandidates(items, 'code-review', null);
    expect(result[0]).toMatchObject({
      token: 'code-review',
      scope: 'project',
      dir: '.agents/skills',
    });
  });

  it('finds a skill by its own folder, but never by the directory it sits in', () => {
    const nested = buildSkillMentionItems([
      {
        scope: 'project',
        dir: '.claude/skills',
        truncated: false,
        skills: [
          skill({ name: 'pdf', relativePath: '.claude/skills/documents/pdf/SKILL.md' }),
          skill({ name: 'lint', relativePath: '.claude/skills/lint/SKILL.md' }),
        ],
      },
    ]);
    expect(selectSkillMentionCandidates(nested, 'documents', null).map((i) => i.token)).toEqual([
      'pdf',
    ]);
    expect(selectSkillMentionCandidates(nested, 'claude', null)).toEqual([]);
  });
});

describe('buildSkillMentionRewrites', () => {
  const items = buildSkillMentionItems(GROUPS);

  it('expands global skill tokens to absolute skill paths when present', () => {
    const result = expandInText('run $global-only', items, new Set(['~/.claude/skills']));

    expect(result).toBe(
      'run use /global-only [Skill Path](/home/user/.claude/skills/global-only/SKILL.md)'
    );
  });

  it('uses the selected provider directories before resolving duplicate tokens', () => {
    const result = expandInText('run $code-review', items, new Set(['.claude/skills']));

    expect(result).toBe('run use /code-review [Skill Path](.claude/skills/code-review/SKILL.md)');
  });

  it('leaves unknown, filtered, shadowed and partial skill paths in the pasted text', () => {
    const allowed = getAllowedSkillMentionDirs({ cliType: 'builtin', agentType: 'codex' });
    const valid = 'use /code-review [Skill Path](.agents/skills/code-review/SKILL.md)';
    const mismatches = [
      valid.replace('/code-review ', '/unknown '),
      valid.replace('code-review/SKILL', 'other/SKILL'),
      valid.replace('.agents/', '.claude/'),
      valid.slice(0, -1),
      'reuse /code-review [Skill Path](.agents/skills/code-review/SKILL.md)',
      'use /claude-only [Skill Path](.claude/skills/claude-only/SKILL.md)',
    ].join('\n');
    expect(preparePastedSkillMentions(mismatches, items, allowed, '')).toBeNull();
    expect(preparePastedSkillMentions(valid, [], allowed, '')).toBeNull();
    expect(preparePastedSkillMentions(valid, items, allowed, 'suffix')).toBeNull();
    const shadowed = valid.replace('.agents/', '.claude/');
    expect(preparePastedSkillMentions(valid + '\n' + shadowed, items, null, '')).toEqual({
      text: '$code-review\n' + shadowed,
      mentions: [{ kind: 'skill', value: 'code-review', start: 0, end: 12 }],
    });
  });

  it('round-trips repeated home skills with escaped paths and preserves surrounding text', () => {
    const home = buildSkillMentionItems([
      {
        scope: 'global',
        dir: '~/.agents/skills',
        skills: [
          skill({
            name: 'review',
            relativePath: 'review/SKILL.md',
            absolutePath: 'C:\\Demo (team)\\review\\SKILL.md',
          }),
        ],
      },
    ]);
    const text = '📝 $review\nand $review now';
    const copy = expandInText(text, home, null);
    expect(preparePastedSkillMentions(copy, home, null, '')).toEqual({
      text,
      mentions: [
        { kind: 'skill', value: 'review', start: 3, end: 10 },
        { kind: 'skill', value: 'review', start: 15, end: 22 },
      ],
    });
  });

  it('does not expand an already annotated skill token again', () => {
    const text = 'run $deep-research [Skill Path](.agents/skills/deep-research/SKILL.md)';

    expect(expandInText(text, items, null)).toBe(text);
  });

  it('excludes read-only skills-lock.json entries from mention candidates and prompt expansion', () => {
    const lockfileGroups: ProjectSkillGroup[] = [
      ...GROUPS,
      {
        scope: 'project',
        dir: 'skills-lock.json',
        sourceKind: 'lockfile',
        truncated: false,
        skills: [
          skill({
            id: 'skills-lock.json/open-code-review',
            name: 'open-code-review',
            relativePath: 'skills/open-code-review/SKILL.md',
            lockfile: {
              source: 'example-org/open-code-review',
              sourceType: 'github',
              ref: 'v1.14.5',
            },
          }),
          skill({
            id: 'skills-lock.json/local-locked',
            name: 'local-locked',
            relativePath: 'skills/local-locked/SKILL.md',
            lockfile: {
              source: './skills',
              sourceType: 'local',
            },
          }),
        ],
      },
      {
        scope: 'project',
        dir: '.agents/skills',
        truncated: false,
        skills: [
          skill({
            id: '.agents/skills/tagged-locked',
            name: 'tagged-locked',
            relativePath: '.agents/skills/tagged-locked/SKILL.md',
            lockfile: {
              source: 'example-org/tagged-locked',
              sourceType: 'github',
            },
          }),
        ],
      },
    ];

    const mentionItems = buildSkillMentionItems(lockfileGroups);
    const allTokens = selectSkillMentionCandidates(mentionItems, '', null).map(
      (item) => item.token
    );
    expect(allTokens).not.toContain('open-code-review');
    expect(allTokens).not.toContain('local-locked');
    expect(allTokens).not.toContain('tagged-locked');
    expect(allTokens).toContain('code-review');

    expect(expandInText('run $open-code-review and $local-locked', mentionItems, null)).toBe(
      'run $open-code-review and $local-locked'
    );
  });
});

describe('system scope skills', () => {
  const SYSTEM_GROUP: ProjectSkillGroup = {
    scope: 'system',
    dir: '~/.codex/skills/.system',
    truncated: false,
    skills: [
      skill({
        name: 'imagegen',
        relativePath: '~/.codex/skills/.system/imagegen/SKILL.md',
        absolutePath: '/home/user/.codex/skills/.system/imagegen/SKILL.md',
      }),
    ],
  };

  it('orders duplicate tokens project → global → system', () => {
    const items = buildSkillMentionItems([
      {
        scope: 'system',
        dir: '~/.codex/skills/.system',
        truncated: false,
        skills: [skill({ name: 'dup', relativePath: '~/.codex/skills/.system/dup/SKILL.md' })],
      },
      {
        scope: 'project',
        dir: '.agents/skills',
        truncated: false,
        skills: [skill({ name: 'dup', relativePath: '.agents/skills/dup/SKILL.md' })],
      },
      {
        scope: 'global',
        dir: '~/.claude/skills',
        truncated: false,
        skills: [skill({ name: 'dup', relativePath: '~/.claude/skills/dup/SKILL.md' })],
      },
    ]);

    expect(items.map((item) => item.scope)).toEqual(['project', 'global', 'system']);
  });
});

describe('hasProjectSkillSource and resolveLinkedWorkspaceGitHubRepo', () => {
  it('treats a Code Collab provider backed by a local project as a local skill source without GitHub', () => {
    expect(
      hasProjectSkillSource({
        kind: 'provider',
        localProject: {
          workspaceId: 'ws-1' as never,
          machineId: 'machine-1' as never,
          localProjectId: 'local-1' as never,
        },
      })
    ).toBe(true);
    expect(
      hasProjectSkillSource({
        kind: 'provider',
        localProject: {
          machineId: 'machine-1' as never,
          localProjectId: 'local-1' as never,
        },
      })
    ).toBe(false);
    expect(
      hasProjectSkillSource({
        kind: 'provider',
        githubRepoFullName: 'lodyai/lody',
      })
    ).toBe(true);
  });

  it('resolves workspace-linked GitHub repositories case-insensitively and rejects unlinked remotes', () => {
    const repositories = [
      { fullName: 'LodyAI/Lody', private: true },
      { repoFullName: 'LodyAI/Docs', private: false },
    ];
    expect(resolveLinkedWorkspaceGitHubRepo('lodyai/lody', repositories)).toEqual({
      fullName: 'LodyAI/Lody',
      isPublic: false,
    });
    expect(resolveLinkedWorkspaceGitHubRepo('lodyai/docs', repositories)).toEqual({
      fullName: 'LodyAI/Docs',
      isPublic: true,
    });
    expect(resolveLinkedWorkspaceGitHubRepo('lodyai/unlinked', repositories)).toBeNull();
    expect(resolveLinkedWorkspaceGitHubRepo('lodyai/lody', undefined)).toBeNull();
  });
});

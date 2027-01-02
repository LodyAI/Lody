import { describe, expect, it } from 'vitest';

import {
  DEFAULT_AGENTS_GLOBAL_SKILL_DIR,
  ALL_KNOWN_GLOBAL_SKILL_DIRS,
  ALL_KNOWN_SYSTEM_SKILL_DIRS,
  DEFAULT_GLOBAL_SKILL_DIR,
  DEFAULT_PROJECT_SKILL_DIR,
  applyProjectSkillsResultBudget,
  compareProjectSkillScope,
  extractProjectSkillMetadata,
  getRegisteredGlobalSkillDirs,
  getRegisteredSkillDirs,
  getRegisteredSystemSkillDirs,
  getSkillScanCandidateDirs,
  isRegisteredSkillAgentType,
  parseSkillsLockFile,
} from '../src/acp/skills';
import { BUILTIN_AGENTS } from '../src/ai';

describe('project skills helpers', () => {
  it('keeps the invocation name separate from the optional display_name', () => {
    expect(
      extractProjectSkillMetadata(
        '---\nname: review-code\ndisplay_name: "  代码审查  "\ndescription: Find regressions\n---',
        'dir'
      )
    ).toEqual({ name: 'review-code', displayName: '代码审查', description: 'Find regressions' });
    expect(extractProjectSkillMetadata("---\ndisplay_name: '  '\n---", 'dir')).toEqual({
      name: 'dir',
    });
  });

  it('maps registered agents to provider-specific project directories', () => {
    const dirs = getRegisteredSkillDirs([
      { cliType: 'builtin', agentType: 'codex' },
      { cliType: 'builtin', agentType: 'claude' },
      { cliType: 'registry', agentType: 'qwen-code' },
      { cliType: 'registry', agentType: 'eve' },
      { cliType: 'custom', agentType: 'team-agent' },
    ]);

    expect([...dirs].sort()).toEqual(
      [DEFAULT_PROJECT_SKILL_DIR, '.claude/skills', '.qwen/skills', 'agent/skills'].sort()
    );
  });

  it('includes project .agents/skills only for agents with verified support', () => {
    const agents = [
      'amp-acp',
      'auggie',
      'autohand',
      'codex',
      'codex-acp',
      'cortex-code',
      'cursor',
      'fast-agent',
      'gemini',
      'github-copilot-cli',
      'goose',
      'kilo',
      'kimi',
      'kimi-code',
      'opencode',
      'pi-acp',
    ];

    for (const agentType of agents) {
      expect(
        getRegisteredSkillDirs([{ cliType: 'registry', agentType }]).has(DEFAULT_PROJECT_SKILL_DIR)
      ).toBe(true);
    }
  });

  it('does not assign project .agents/skills to unsupported or unconfirmed agents', () => {
    const agents = [
      'agoragentic-acp',
      'claude',
      'cline',
      'codebuddy-code',
      'deepagents',
      'devin',
      'factory-droid',
      'mistral-vibe',
      'qoder',
      'qwen-code',
      'team-agent',
    ];

    for (const agentType of agents) {
      expect(
        getRegisteredSkillDirs([{ cliType: 'registry', agentType }]).has(DEFAULT_PROJECT_SKILL_DIR)
      ).toBe(false);
    }
    expect([
      ...getRegisteredSkillDirs([{ cliType: 'registry', agentType: 'factory-droid' }]),
    ]).toEqual(['.factory/skills', '.agent/skills']);
  });

  it('maps registered agents to verified current-user global directories for UI annotation', () => {
    const agents = [
      { cliType: 'builtin' as const, agentType: 'codex' },
      { cliType: 'builtin' as const, agentType: 'claude' },
      { cliType: 'registry' as const, agentType: 'goose' },
      { cliType: 'registry' as const, agentType: 'opencode' },
      { cliType: 'custom' as const, agentType: 'team-agent' },
    ];

    expect([...getRegisteredGlobalSkillDirs(agents)].sort()).toEqual([
      DEFAULT_AGENTS_GLOBAL_SKILL_DIR,
      '~/.claude/skills',
      '~/.codex/skills',
      '~/.config/goose/skills',
      '~/.config/opencode/skills',
    ]);
    expect([
      ...getRegisteredGlobalSkillDirs([{ cliType: 'registry', agentType: 'amp-acp' }]),
    ]).toEqual([DEFAULT_GLOBAL_SKILL_DIR, '~/.claude/skills']);
  });

  it('does not assign the standard global alias to agents without verified support', () => {
    expect([
      ...getRegisteredGlobalSkillDirs([{ cliType: 'registry', agentType: 'cline' }]),
    ]).toEqual(['~/.cline/skills']);
    // Project dirs but no global dir at all — distinct from an all-empty mapping.
    expect([
      ...getRegisteredGlobalSkillDirs([{ cliType: 'registry', agentType: 'promptscript' }]),
    ]).toEqual([]);
    expect([
      ...getRegisteredSkillDirs([{ cliType: 'registry', agentType: 'promptscript' }]),
    ]).toEqual([DEFAULT_PROJECT_SKILL_DIR]);
    expect([
      ...getRegisteredGlobalSkillDirs([{ cliType: 'registry', agentType: 'deepagents' }]),
    ]).toEqual([]);
  });

  it('maps pi, grok, kimi, and deepseek to the shared ~/.agents/skills dir their engines scan', () => {
    for (const agentType of [
      'pi',
      'pi-acp',
      'grok',
      'kimi',
      'kimi-code',
      'kimi-code-cli',
      'deepseek',
      'dimcode',
    ]) {
      expect(
        getRegisteredGlobalSkillDirs([{ cliType: 'registry', agentType }]).has(
          DEFAULT_AGENTS_GLOBAL_SKILL_DIR
        )
      ).toBe(true);
    }
  });

  it('keeps OMP skills separate from the Pi profile', () => {
    const agent = { cliType: 'builtin' as const, agentType: 'omp' };
    const project = getRegisteredSkillDirs([agent]);
    const global = getRegisteredGlobalSkillDirs([agent]);
    expect(project.has('.omp/skills')).toBe(true);
    expect(project.has(DEFAULT_PROJECT_SKILL_DIR)).toBe(true);
    expect(global.has('~/.omp/agent/skills')).toBe(true);
    expect(global.has(DEFAULT_AGENTS_GLOBAL_SKILL_DIR)).toBe(true);
    expect(global.has('~/.pi/agent/skills')).toBe(false);
  });

  it('maps kimi to the .kimi-code brand dirs its engine scans, not the .kimi ones', () => {
    for (const agentType of ['kimi', 'kimi-code', 'kimi-code-cli']) {
      const agent = { cliType: 'registry' as const, agentType };
      expect([...getRegisteredSkillDirs([agent])].sort()).toEqual(
        [DEFAULT_PROJECT_SKILL_DIR, '.kimi-code/skills'].sort()
      );
      expect(getRegisteredGlobalSkillDirs([agent]).has('~/.kimi-code/skills')).toBe(true);
    }
    expect(ALL_KNOWN_GLOBAL_SKILL_DIRS).not.toContain('~/.kimi/skills');
    expect(getSkillScanCandidateDirs()).not.toContain('.kimi/skills');
  });

  it('maps Lody Agent to its workspace and user skill dirs', () => {
    const agent = { cliType: 'builtin' as const, agentType: 'sorbet' };
    expect([...getRegisteredSkillDirs([agent])]).toEqual([DEFAULT_PROJECT_SKILL_DIR]);
    expect([...getRegisteredGlobalSkillDirs([agent])]).toEqual([DEFAULT_AGENTS_GLOBAL_SKILL_DIR]);
  });

  it('maps antigravity to its workspace, gemini, shared ~/.agents/skills, and built-in dirs', () => {
    for (const agentType of ['antigravity', 'antigravity-cli']) {
      const agent = { cliType: 'builtin' as const, agentType };
      expect([...getRegisteredSkillDirs([agent])].sort()).toEqual(
        [DEFAULT_PROJECT_SKILL_DIR, '.agent/skills'].sort()
      );
      expect([...getRegisteredGlobalSkillDirs([agent])].sort()).toEqual(
        [
          DEFAULT_AGENTS_GLOBAL_SKILL_DIR,
          '~/.gemini/antigravity-cli/skills',
          '~/.gemini/config/skills',
          '~/.gemini/skills',
        ].sort()
      );
      expect([...getRegisteredSystemSkillDirs([agent])]).toEqual([
        '~/.gemini/antigravity-cli/builtin/skills',
      ]);
    }
  });

  it('registers every builtin agent type so none falls back to an unfiltered menu', () => {
    for (const { agentType } of BUILTIN_AGENTS) {
      expect(isRegisteredSkillAgentType(agentType)).toBe(true);
    }
  });

  it('exposes codex built-in system skill dirs separate from global dirs', () => {
    expect(ALL_KNOWN_SYSTEM_SKILL_DIRS).toContain('~/.codex/skills/.system');
    // System dirs are their own scope; they must not leak into the global list.
    expect(ALL_KNOWN_GLOBAL_SKILL_DIRS).not.toContain('~/.codex/skills/.system');
  });

  it('maps only codex agents to their system skill directory', () => {
    expect([...getRegisteredSystemSkillDirs([{ cliType: 'builtin', agentType: 'codex' }])]).toEqual(
      ['~/.codex/skills/.system']
    );
    expect([
      ...getRegisteredSystemSkillDirs([{ cliType: 'registry', agentType: 'codex-acp' }]),
    ]).toEqual(['~/.codex/skills/.system']);
    expect([
      ...getRegisteredSystemSkillDirs([{ cliType: 'builtin', agentType: 'claude' }]),
    ]).toEqual([]);
    expect([
      ...getRegisteredSystemSkillDirs([{ cliType: 'registry', agentType: 'goose' }]),
    ]).toEqual([]);
  });

  it('orders skill scopes project → global → system', () => {
    expect(compareProjectSkillScope('project', 'global')).toBeLessThan(0);
    expect(compareProjectSkillScope('global', 'system')).toBeLessThan(0);
    expect(compareProjectSkillScope('system', 'project')).toBeGreaterThan(0);
    expect(['system', 'project', 'global'].sort(compareProjectSkillScope)).toEqual([
      'project',
      'global',
      'system',
    ]);
  });

  it('drops skill content after the aggregate response budget is exhausted', () => {
    const groups = [
      {
        scope: 'project' as const,
        dir: '.agents/skills',
        truncated: false,
        skills: [
          {
            id: '.agents/skills/one',
            name: 'one',
            relativePath: '.agents/skills/one/SKILL.md',
            isSymlink: false,
            content: '1234',
          },
          {
            id: '.agents/skills/two',
            name: 'two',
            relativePath: '.agents/skills/two/SKILL.md',
            isSymlink: false,
            content: '5678',
          },
        ],
      },
    ];

    expect(applyProjectSkillsResultBudget(groups, { maxContentBytes: 4 })).toEqual([
      {
        scope: 'project',
        dir: '.agents/skills',
        truncated: false,
        skills: [
          {
            id: '.agents/skills/one',
            name: 'one',
            relativePath: '.agents/skills/one/SKILL.md',
            isSymlink: false,
            content: '1234',
          },
          {
            id: '.agents/skills/two',
            name: 'two',
            relativePath: '.agents/skills/two/SKILL.md',
            isSymlink: false,
          },
        ],
      },
    ]);
    expect(groups[0]?.skills[1]?.content).toBe('5678');
  });

  it('drops skills after the aggregate skill count budget is exhausted', () => {
    const groups = [
      {
        scope: 'project' as const,
        dir: '.agents/skills',
        truncated: false,
        skills: [
          {
            id: '.agents/skills/one',
            name: 'one',
            relativePath: '.agents/skills/one/SKILL.md',
            isSymlink: false,
          },
          {
            id: '.agents/skills/two',
            name: 'two',
            relativePath: '.agents/skills/two/SKILL.md',
            isSymlink: false,
          },
        ],
      },
      {
        scope: 'project' as const,
        dir: '.claude/skills',
        truncated: false,
        skills: [
          {
            id: '.claude/skills/three',
            name: 'three',
            relativePath: '.claude/skills/three/SKILL.md',
            isSymlink: false,
          },
          {
            id: '.claude/skills/four',
            name: 'four',
            relativePath: '.claude/skills/four/SKILL.md',
            isSymlink: false,
          },
        ],
      },
    ];

    expect(applyProjectSkillsResultBudget(groups, { maxSkills: 3 })).toEqual([
      groups[0],
      {
        scope: 'project',
        dir: '.claude/skills',
        truncated: true,
        skills: [
          {
            id: '.claude/skills/three',
            name: 'three',
            relativePath: '.claude/skills/three/SKILL.md',
            isSymlink: false,
          },
        ],
      },
    ]);
    expect(groups[1]?.skills).toHaveLength(2);
  });

  it('parses v1 and v2 skills-lock.json entries and ignores malformed content', () => {
    const v2 = JSON.stringify({
      version: 2,
      skills: {
        'open-code-review': {
          commit: 'de86a3b8461833376ede9c1ad03cf267d9056432',
          computedHash: '69c20017',
          ref: 'v1.14.5',
          skillPath: 'skills/open-code-review/SKILL.md',
          source: 'alibaba/open-code-review',
          sourceType: 'github',
          via: '.',
        },
        'local-helper': {
          computedHash: 'f1b6e353',
          source: './skills',
          sourceType: 'local',
        },
        'missing-source-type': {
          source: 'example/no-type',
        },
        ' ': {
          source: 'example/blank-key',
          sourceType: 'github',
        },
        'not-an-object': 'invalid',
      },
    });
    expect(parseSkillsLockFile(`\uFEFF${v2}`)).toEqual([
      {
        key: 'local-helper',
        source: './skills',
        sourceType: 'local',
      },
      {
        key: 'open-code-review',
        source: 'alibaba/open-code-review',
        sourceType: 'github',
        ref: 'v1.14.5',
        commit: 'de86a3b8461833376ede9c1ad03cf267d9056432',
        skillPath: 'skills/open-code-review/SKILL.md',
      },
    ]);

    const v1 = JSON.stringify({
      version: 1,
      skills: {
        'release-notes': {
          source: 'acme/agent-skills',
          sourceType: 'github',
        },
      },
    });
    expect(parseSkillsLockFile(v1)).toEqual([
      {
        key: 'release-notes',
        source: 'acme/agent-skills',
        sourceType: 'github',
      },
    ]);

    expect(parseSkillsLockFile('{ not valid json')).toEqual([]);
    expect(parseSkillsLockFile('[]')).toEqual([]);
    expect(parseSkillsLockFile(JSON.stringify({ version: 'bad', skills: {} }))).toEqual([]);
    expect(parseSkillsLockFile(JSON.stringify({ version: 2, skills: [] }))).toEqual([]);
  });
});

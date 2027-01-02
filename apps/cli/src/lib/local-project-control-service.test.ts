import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { magpieProfileDirectory } from '../agent/magpie-profile';
import { LocalProjectControlService } from './local-project-control-service';
import type { Logger } from '../utils/logger';

function createLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(),
    close: vi.fn(),
  } as unknown as Logger;
}

async function createTempProject(): Promise<string> {
  // Resolve symlinks (e.g. macOS /var -> /private/var) so the scanner's
  // realpath-based `absolutePath` matches paths the tests build from this root.
  return await realpath(await mkdtemp(join(tmpdir(), 'lody-local-project-')));
}

async function createDirectorySymlink(targetPath: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(targetPath, linkPath, 'dir');
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      return false;
    }
    throw error;
  }
}

describe('LocalProjectControlService file browsing security', () => {
  it('lists native Codex skills and keeps the requested Magpie gateway scoped', async () => {
    const homePath = await createTempProject();
    vi.stubEnv('LODY_DATA_DIR', join(homePath, '.lody-test'));
    const service = new LocalProjectControlService(createLogger());
    const gateway = 'http://127.0.0.1:3425';
    try {
      for (const name of ['magpie-skills', 'magpie-setup', 'personal']) {
        const dir = join(homePath, '.codex/skills', name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\nSynthetic.`);
      }
      const normal = await service.listGlobalSkills({ homePath });
      expect(
        normal.groups.map(({ scope, dir, skills }) => ({
          scope,
          dir,
          names: skills.map(({ name }) => name),
        }))
      ).toEqual([
        {
          scope: 'global',
          dir: '~/.codex/skills',
          names: ['magpie-setup', 'magpie-skills', 'personal'],
        },
      ]);
      const scoped = await service.listGlobalSkills({
        homePath,
        magpieGatewayUrl: gateway,
        knownFingerprint: normal.contentFingerprint,
      });
      const paths = (result: typeof scoped) =>
        result.groups.flatMap((group) => group.skills.map((skill) => skill.absolutePath));
      const personal = join(homePath, '.codex/skills/personal/SKILL.md');
      const setup = join(homePath, '.codex/skills/magpie-setup/SKILL.md');
      const router = join(homePath, '.codex/skills/magpie-skills/SKILL.md');
      expect(paths(scoped)).toEqual([personal, setup, router]);

      const profile = magpieProfileDirectory(
        join(getLodyDataDir(undefined, homePath), 'magpie'),
        gateway,
        'codex'
      );
      const local = join(profile, 'skills', 'magpie-setup');
      await mkdir(local, { recursive: true });
      await writeFile(join(local, 'SKILL.md'), 'Profile-specific setup.');
      const changed = await service.listGlobalSkills({
        homePath,
        magpieGatewayUrl: gateway,
        knownFingerprint: scoped.contentFingerprint,
      });
      expect(paths(changed)).toEqual([personal, join(local, 'SKILL.md'), router]);

      await writeFile(setup, 'Edited native setup.');
      const cached = await service.listGlobalSkills({
        homePath,
        magpieGatewayUrl: gateway,
        knownFingerprint: changed.contentFingerprint,
      });
      expect(cached.unchanged).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('blocks direct .git directory browsing and file reads', async () => {
    const rootPath = await createTempProject();
    try {
      await mkdir(join(rootPath, '.git'), { recursive: true });
      await writeFile(join(rootPath, '.git', 'config'), '[remote "origin"]\n');

      const service = new LocalProjectControlService(createLogger());

      await expect(service.listProjectDirectory(rootPath, '.git')).rejects.toThrow(
        'Project directory is not browsable.'
      );
      expect(await service.readProjectFileAsync(rootPath, '.git/config')).toBeNull();

      const rootList = await service.listProjectDirectory(rootPath, '');
      expect(rootList.entries.map((entry) => entry.name)).not.toContain('.git');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('blocks direct reads of gitignored files', async () => {
    const rootPath = await createTempProject();
    try {
      await writeFile(join(rootPath, '.gitignore'), '.env\n');
      await writeFile(join(rootPath, '.env'), 'SECRET=value\n');

      const service = new LocalProjectControlService(createLogger());

      expect(await service.readProjectFileAsync(rootPath, '.env')).toBeNull();

      const rootList = await service.listProjectDirectory(rootPath, '');
      expect(rootList.entries.map((entry) => entry.name)).not.toContain('.env');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('rejects symlink directory browsing outside the project root', async () => {
    const rootPath = await createTempProject();
    const outsidePath = await createTempProject();
    try {
      await writeFile(join(outsidePath, 'secret.txt'), 'outside\n');
      const symlinkCreated = await createDirectorySymlink(outsidePath, join(rootPath, 'outside'));
      if (!symlinkCreated) {
        return;
      }

      const service = new LocalProjectControlService(createLogger());

      await expect(service.listProjectDirectory(rootPath, 'outside')).rejects.toThrow(
        'Project directory path escapes project root.'
      );

      const rootList = await service.listProjectDirectory(rootPath, '');
      expect(rootList.entries.map((entry) => entry.name)).not.toContain('outside');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
      await rm(outsidePath, { recursive: true, force: true });
    }
  });
});

describe('LocalProjectControlService project skills', () => {
  it('follows in-project symlinked skill directories and lists every duplicate entry', async () => {
    const rootPath = await createTempProject();
    try {
      await mkdir(join(rootPath, '.agents', 'skills', 'review'), { recursive: true });
      await mkdir(join(rootPath, '.claude'), { recursive: true });
      await writeFile(
        join(rootPath, '.agents', 'skills', 'review', 'SKILL.md'),
        `---
name: Review Bot
description: Checks diffs
---
`
      );
      const groupSymlinkCreated = await createDirectorySymlink(
        join(rootPath, '.agents', 'skills'),
        join(rootPath, '.claude', 'skills')
      );
      const duplicateSymlinkCreated = await createDirectorySymlink(
        join(rootPath, '.agents', 'skills', 'review'),
        join(rootPath, '.agents', 'skills', 'review-alias')
      );
      if (!groupSymlinkCreated || !duplicateSymlinkCreated) {
        return;
      }

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listProjectSkills(rootPath, [
        '.agents/skills',
        '.claude/skills',
      ]);

      const agentsGroup = result.groups.find((group) => group.dir === '.agents/skills');
      const claudeGroup = result.groups.find((group) => group.dir === '.claude/skills');

      // Both the real skill and its in-repo symlink alias are listed (no dedup):
      // duplicates and symlinks are surfaced so the UI shows every entry.
      expect(agentsGroup?.skills).toHaveLength(2);
      const realSkill = agentsGroup?.skills.find(
        (skill) => skill.relativePath === '.agents/skills/review/SKILL.md'
      );
      const aliasSkill = agentsGroup?.skills.find(
        (skill) => skill.relativePath === '.agents/skills/review-alias/SKILL.md'
      );
      expect(realSkill).toMatchObject({ isSymlink: false });
      expect(aliasSkill).toMatchObject({
        isSymlink: true,
        symlinkTarget: '.agents/skills/review',
      });

      // The whole group is also reachable through the .claude/skills symlink.
      expect(claudeGroup?.skills).toHaveLength(2);
      expect(claudeGroup?.skills.map((skill) => skill.relativePath).sort()).toEqual([
        '.claude/skills/review-alias/SKILL.md',
        '.claude/skills/review/SKILL.md',
      ]);
      for (const skill of claudeGroup?.skills ?? []) {
        expect(skill.isSymlink).toBe(true);
      }
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('answers a matching knownFingerprint without sending skill bodies', async () => {
    const rootPath = await createTempProject();
    try {
      const skillPath = join(rootPath, '.agents', 'skills', 'review', 'SKILL.md');
      await mkdir(join(rootPath, '.agents', 'skills', 'review'), { recursive: true });
      await writeFile(
        skillPath,
        '---\nname: Review Bot\ndisplay_name: 审查助手\n---\nCheck the diff.\n'
      );
      const service = new LocalProjectControlService(createLogger());

      const first = await service.listProjectSkills(rootPath, ['.agents/skills']);
      expect(first.groups[0]?.skills[0]).toMatchObject({
        name: 'Review Bot',
        content: 'Check the diff.',
      });
      expect(first.unchanged).toBeUndefined();
      expect(first.groups[0]?.skills[0]).not.toHaveProperty('displayName');
      const translated = await service.listProjectSkills(rootPath, ['.agents/skills'], {
        knownFingerprint: first.contentFingerprint,
        includeDisplayNames: true,
      });
      expect(translated.groups[0]?.skills[0]).toMatchObject({
        name: 'Review Bot',
        displayName: '审查助手',
      });
      expect(translated.contentFingerprint).not.toBe(first.contentFingerprint);

      const repeat = await service.listProjectSkills(rootPath, ['.agents/skills'], {
        knownFingerprint: first.contentFingerprint,
      });
      expect(repeat).toEqual({
        groups: [],
        contentFingerprint: first.contentFingerprint,
        unchanged: true,
      });

      await writeFile(skillPath, '---\nname: Review Bot 2\n---\nCheck every diff.\n');
      const edited = await service.listProjectSkills(rootPath, ['.agents/skills'], {
        knownFingerprint: first.contentFingerprint,
      });
      expect(edited.unchanged).toBeUndefined();
      expect(edited.contentFingerprint).not.toBe(first.contentFingerprint);
      expect(edited.groups[0]?.skills[0]).toMatchObject({
        name: 'Review Bot 2',
        content: 'Check every diff.',
      });
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('skips dangling skill symlinks as missing entries', async () => {
    const rootPath = await createTempProject();
    try {
      await mkdir(join(rootPath, '.agents', 'skills', 'review'), { recursive: true });
      await mkdir(join(rootPath, '.gemini', 'skills', 'writer'), { recursive: true });
      await mkdir(join(rootPath, '.broken'), { recursive: true });
      await writeFile(
        join(rootPath, '.agents', 'skills', 'review', 'SKILL.md'),
        'name: Review Bot\n'
      );
      await writeFile(join(rootPath, '.gemini', 'skills', 'writer', 'SKILL.md'), 'name: Writer\n');

      const childSymlinkCreated = await createDirectorySymlink(
        join(rootPath, '.agents', 'skills', 'missing'),
        join(rootPath, '.gemini', 'skills', 'web-design-guidelines')
      );
      const groupSymlinkCreated = await createDirectorySymlink(
        join(rootPath, '.agents', 'missing-skills'),
        join(rootPath, '.broken', 'skills')
      );
      if (!childSymlinkCreated || !groupSymlinkCreated) {
        return;
      }

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listProjectSkills(rootPath, [
        '.agents/skills',
        '.gemini/skills',
        '.broken/skills',
      ]);

      expect(result.groups.map((group) => group.dir)).toEqual(['.agents/skills', '.gemini/skills']);
      expect(result.groups[1]?.skills.map((skill) => skill.relativePath)).toEqual([
        '.gemini/skills/writer/SKILL.md',
      ]);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('discovers skills inside gitignored directories while keeping .git, external symlinks, and general file reads blocked', async () => {
    const rootPath = await createTempProject();
    const outsidePath = await createTempProject();
    try {
      await writeFile(join(rootPath, '.gitignore'), '.agents/skills/\n.claude/skills/\n.env\n');
      await writeFile(join(rootPath, '.env'), 'SECRET=value\n');
      await mkdir(join(rootPath, '.agents', 'skills', 'installed'), { recursive: true });
      await mkdir(join(rootPath, '.claude', 'skills', 'direct'), { recursive: true });
      await mkdir(join(rootPath, 'tracked-skills', 'shared'), { recursive: true });
      await mkdir(join(rootPath, '.git', 'skills', 'leak'), { recursive: true });
      await mkdir(join(rootPath, '.git', 'hidden-skill'), { recursive: true });
      await mkdir(join(outsidePath, 'external-skill'), { recursive: true });

      await writeFile(
        join(rootPath, '.agents', 'skills', 'installed', 'SKILL.md'),
        '---\nname: installed-skill\n---\nInstalled via postinstall.\n'
      );
      await writeFile(
        join(rootPath, '.claude', 'skills', 'direct', 'SKILL.md'),
        '---\nname: direct-skill\n---\nDirect Claude skill.\n'
      );
      await writeFile(
        join(rootPath, 'tracked-skills', 'shared', 'SKILL.md'),
        '---\nname: shared-skill\n---\nTracked target.\n'
      );
      await writeFile(
        join(rootPath, '.git', 'skills', 'leak', 'SKILL.md'),
        '---\nname: git-leak\n---\nMust stay blocked.\n'
      );
      await writeFile(
        join(rootPath, '.git', 'hidden-skill', 'SKILL.md'),
        '---\nname: git-symlink-leak\n---\nMust stay blocked.\n'
      );
      await writeFile(
        join(outsidePath, 'external-skill', 'SKILL.md'),
        '---\nname: outside-skill\n---\nMust stay skipped.\n'
      );

      const symlinksCreated =
        (await createDirectorySymlink(
          join(rootPath, '.agents', 'skills', 'installed'),
          join(rootPath, '.claude', 'skills', 'from-ignored')
        )) &&
        (await createDirectorySymlink(
          join(rootPath, 'tracked-skills', 'shared'),
          join(rootPath, '.claude', 'skills', 'from-tracked')
        )) &&
        (await createDirectorySymlink(
          join(rootPath, '.git', 'hidden-skill'),
          join(rootPath, '.agents', 'skills', 'git-escape')
        )) &&
        (await createDirectorySymlink(
          join(outsidePath, 'external-skill'),
          join(rootPath, '.agents', 'skills', 'external')
        ));

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listProjectSkills(rootPath, [
        '.agents/skills',
        '.claude/skills',
        '.git/skills',
      ]);

      expect(result.groups.map((group) => group.dir)).toEqual(['.agents/skills', '.claude/skills']);

      const agentsGroup = result.groups.find((group) => group.dir === '.agents/skills');
      expect(agentsGroup?.skills.map((skill) => skill.relativePath)).toEqual([
        '.agents/skills/installed/SKILL.md',
      ]);
      if (symlinksCreated) {
        expect(agentsGroup?.skippedExternalSymlinks).toBe(1);
      }

      const claudeGroup = result.groups.find((group) => group.dir === '.claude/skills');
      if (symlinksCreated) {
        expect(claudeGroup?.skills.map((skill) => skill.relativePath).sort()).toEqual([
          '.claude/skills/direct/SKILL.md',
          '.claude/skills/from-ignored/SKILL.md',
          '.claude/skills/from-tracked/SKILL.md',
        ]);
        expect(
          claudeGroup?.skills.find(
            (skill) => skill.relativePath === '.claude/skills/from-ignored/SKILL.md'
          )
        ).toMatchObject({
          name: 'installed-skill',
          isSymlink: true,
          symlinkTarget: '.agents/skills/installed',
        });
        expect(
          claudeGroup?.skills.find(
            (skill) => skill.relativePath === '.claude/skills/from-tracked/SKILL.md'
          )
        ).toMatchObject({
          name: 'shared-skill',
          isSymlink: true,
          symlinkTarget: 'tracked-skills/shared',
        });
      } else {
        expect(claudeGroup?.skills.map((skill) => skill.relativePath)).toEqual([
          '.claude/skills/direct/SKILL.md',
        ]);
      }

      // General file browsing/reading must still respect .gitignore and block .git.
      expect(await service.readProjectFileAsync(rootPath, '.env')).toBeNull();
      const rootList = await service.listProjectDirectory(rootPath, '');
      expect(rootList.entries.map((entry) => entry.name)).not.toContain('.env');
      expect(rootList.entries.map((entry) => entry.name)).not.toContain('.git');
      const allFiles = await service.listProjectFiles(rootPath);
      expect(allFiles.paths).not.toContain('.env');
      expect(allFiles.paths).not.toContain('.agents/skills/installed/SKILL.md');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
      await rm(outsidePath, { recursive: true, force: true });
    }
  });

  it('skips skill symlinks that resolve outside the project root', async () => {
    const rootPath = await createTempProject();
    const outsidePath = await createTempProject();
    try {
      await mkdir(join(rootPath, '.agents', 'skills'), { recursive: true });
      await mkdir(join(outsidePath, 'external-skill'), { recursive: true });
      await writeFile(join(outsidePath, 'external-skill', 'SKILL.md'), 'name: outside\n');
      const symlinkCreated = await createDirectorySymlink(
        join(outsidePath, 'external-skill'),
        join(rootPath, '.agents', 'skills', 'external')
      );
      if (!symlinkCreated) {
        return;
      }

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listProjectSkills(rootPath, ['.agents/skills']);

      expect(result.groups).toEqual([
        {
          scope: 'project',
          dir: '.agents/skills',
          skills: [],
          truncated: false,
          skippedExternalSymlinks: 1,
        },
      ]);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
      await rm(outsidePath, { recursive: true, force: true });
    }
  });

  it('lists current-user global skills in catalog-layout subdirectories', async () => {
    const homePath = await createTempProject();
    try {
      await mkdir(join(homePath, '.agents', 'skills', '.system', 'imagegen'), { recursive: true });
      await writeFile(
        join(homePath, '.agents', 'skills', '.system', 'imagegen', 'SKILL.md'),
        `---
name: imagegen
description: Generates images
---
`
      );
      await mkdir(join(homePath, '.agents', 'skills', 'catalog', 'ignored'), {
        recursive: true,
      });
      await writeFile(
        join(homePath, '.agents', 'skills', 'catalog', 'SKILL.md'),
        `---
name: catalog-skill
description: Shadows nested skills
---
`
      );
      await writeFile(
        join(homePath, '.agents', 'skills', 'catalog', 'ignored', 'SKILL.md'),
        `---
name: ignored
---
`
      );

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({ homePath });

      expect(result.groups).toEqual([
        {
          scope: 'global',
          dir: '~/.agents/skills',
          skills: [
            {
              id: '~/.agents/skills/catalog',
              name: 'catalog-skill',
              description: 'Shadows nested skills',
              relativePath: '~/.agents/skills/catalog/SKILL.md',
              absolutePath: join(homePath, '.agents', 'skills', 'catalog', 'SKILL.md'),
              isSymlink: false,
            },
            {
              id: '~/.agents/skills/imagegen',
              name: 'imagegen',
              description: 'Generates images',
              relativePath: '~/.agents/skills/.system/imagegen/SKILL.md',
              absolutePath: join(homePath, '.agents', 'skills', '.system', 'imagegen', 'SKILL.md'),
              isSymlink: false,
            },
          ],
          truncated: false,
        },
      ]);
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('returns global and system skills together from one home scan', async () => {
    const homePath = await createTempProject();
    try {
      await mkdir(join(homePath, '.agents', 'skills', 'pr-writer'), { recursive: true });
      await writeFile(
        join(homePath, '.agents', 'skills', 'pr-writer', 'SKILL.md'),
        `---
name: pr-writer
---
`
      );
      await mkdir(join(homePath, '.codex', 'skills', '.system', 'imagegen'), { recursive: true });
      await writeFile(
        join(homePath, '.codex', 'skills', '.system', 'imagegen', 'SKILL.md'),
        `---
name: imagegen
---
`
      );

      await mkdir(join(homePath, '.codex', 'skills', 'personal'), { recursive: true });
      await writeFile(
        join(homePath, '.codex', 'skills', 'personal', 'SKILL.md'),
        '---\nname: personal\n---\n'
      );

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({ homePath });

      expect(
        result.groups.map(({ scope, dir, skills }) => ({
          scope,
          dir,
          names: skills.map(({ name }) => name),
        }))
      ).toEqual([
        { scope: 'global', dir: '~/.agents/skills', names: ['pr-writer'] },
        { scope: 'global', dir: '~/.codex/skills', names: ['personal'] },
        { scope: 'system', dir: '~/.codex/skills/.system', names: ['imagegen'] },
      ]);
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('lists Rovo CLI user skills from ~/.rovo/skills and the older ~/.rovodev/skills', async () => {
    const homePath = await createTempProject();
    try {
      for (const dir of ['.rovo', '.rovodev']) {
        await mkdir(join(homePath, dir, 'skills', 'release-notes'), { recursive: true });
        await writeFile(
          join(homePath, dir, 'skills', 'release-notes', 'SKILL.md'),
          `---
name: release-notes
---
`
        );
      }

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({ homePath });

      expect(
        result.groups.map((group) => ({
          scope: group.scope,
          dir: group.dir,
          paths: group.skills.map((skill) => skill.absolutePath),
        }))
      ).toEqual([
        {
          scope: 'global',
          dir: '~/.rovo/skills',
          paths: [join(homePath, '.rovo', 'skills', 'release-notes', 'SKILL.md')],
        },
        {
          scope: 'global',
          dir: '~/.rovodev/skills',
          paths: [join(homePath, '.rovodev', 'skills', 'release-notes', 'SKILL.md')],
        },
      ]);
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('finds Antigravity user skills through a symlinked config dir and its built-in skills', async () => {
    const homePath = await createTempProject();
    try {
      await mkdir(join(homePath, '.agents', 'skills', 'pr-writer'), { recursive: true });
      await writeFile(
        join(homePath, '.agents', 'skills', 'pr-writer', 'SKILL.md'),
        `---
name: pr-writer
---
`
      );
      await mkdir(join(homePath, '.gemini', 'config'), { recursive: true });
      await symlink(
        join(homePath, '.agents', 'skills'),
        join(homePath, '.gemini', 'config', 'skills'),
        'dir'
      );
      const builtin = join(homePath, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'browser');
      await mkdir(builtin, { recursive: true });
      await writeFile(
        join(builtin, 'SKILL.md'),
        `---
name: browser
---
`
      );

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({ homePath });
      const names = (dir: string) =>
        result.groups
          .find((group) => group.dir === dir)
          ?.skills.map((skill) => ({ name: skill.name, absolutePath: skill.absolutePath }));

      expect(names('~/.gemini/config/skills')).toEqual([
        {
          name: 'pr-writer',
          // The scanner resolves the link; the agent reads the same file through it.
          absolutePath: join(homePath, '.agents', 'skills', 'pr-writer', 'SKILL.md'),
        },
      ]);
      expect(
        result.groups.find((group) => group.dir === '~/.gemini/antigravity-cli/builtin/skills')
      ).toMatchObject({ scope: 'system', skills: [{ name: 'browser' }] });
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('answers an unchanged global skill scan with its fingerprint only', async () => {
    const homePath = await createTempProject();
    try {
      await mkdir(join(homePath, '.claude', 'skills', 'deploy'), { recursive: true });
      await writeFile(
        join(homePath, '.claude', 'skills', 'deploy', 'SKILL.md'),
        '---\nname: Deploy\n---\nShip it.\n'
      );
      const service = new LocalProjectControlService(createLogger());

      const first = await service.listGlobalSkills({ homePath });
      expect(first.groups.some((group) => group.dir === '~/.claude/skills')).toBe(true);

      const repeat = await service.listGlobalSkills({
        homePath,
        knownFingerprint: first.contentFingerprint,
      });
      expect(repeat).toEqual({
        groups: [],
        contentFingerprint: first.contentFingerprint,
        unchanged: true,
      });

      const stale = await service.listGlobalSkills({ homePath, knownFingerprint: 'stale' });
      expect(stale.groups).toEqual(first.groups);
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('does not scan arbitrary home-relative directories for global skills', async () => {
    const homePath = await createTempProject();
    try {
      await mkdir(join(homePath, 'Documents', 'private-skill'), { recursive: true });
      await writeFile(
        join(homePath, 'Documents', 'private-skill', 'SKILL.md'),
        `---
name: private-skill
---
Secret notes
`
      );

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({ homePath });

      expect(result.groups).toEqual([]);
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  });

  it('skips global skill symlinks that resolve outside the user home', async () => {
    const homePath = await createTempProject();
    const outsidePath = await createTempProject();
    try {
      await mkdir(join(homePath, '.agents', 'skills'), { recursive: true });
      await mkdir(join(outsidePath, 'external-skill'), { recursive: true });
      await writeFile(join(outsidePath, 'external-skill', 'SKILL.md'), 'name: outside\n');
      const symlinkCreated = await createDirectorySymlink(
        join(outsidePath, 'external-skill'),
        join(homePath, '.agents', 'skills', 'external')
      );
      if (!symlinkCreated) {
        return;
      }

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({ homePath });

      expect(result.groups).toEqual([
        {
          scope: 'global',
          dir: '~/.agents/skills',
          skills: [],
          truncated: false,
          skippedExternalSymlinks: 1,
        },
      ]);
    } finally {
      await rm(homePath, { recursive: true, force: true });
      await rm(outsidePath, { recursive: true, force: true });
    }
  });

  it('discovers Codex-magpie skills inside LODY_DATA_DIR even when LODY_DATA_DIR is outside homePath', async () => {
    const homePath = await createTempProject();
    const externalDataDir = await createTempProject();
    const gateway = 'http://127.0.0.1:3425';
    vi.stubEnv('LODY_DATA_DIR', externalDataDir);
    try {
      const magpieCodexSkills = join(
        magpieProfileDirectory(
          join(getLodyDataDir(undefined, homePath), 'magpie'),
          gateway,
          'codex'
        ),
        'skills',
        'magpie-skills'
      );
      await mkdir(magpieCodexSkills, { recursive: true });
      await writeFile(join(magpieCodexSkills, 'SKILL.md'), '---\nname: magpie-skills\n---\n');

      const service = new LocalProjectControlService(createLogger());
      const result = await service.listGlobalSkills({
        homePath,
        magpieGatewayUrl: gateway,
      });

      const codexGroup = result.groups.find(
        (group) => group.dir === '~/.codex/skills/magpie-skills'
      );
      expect(codexGroup?.skills.map((skill) => skill.name)).toEqual(['magpie-skills']);
    } finally {
      vi.unstubAllEnvs();
      await rm(homePath, { recursive: true, force: true });
      await rm(externalDataDir, { recursive: true, force: true });
    }
  });
});

describe('LocalProjectControlService image reads', () => {
  // A 1x1 PNG: its bytes are not valid UTF-8, so a text decode would corrupt
  // them. Reading it must round-trip exactly through the base64 encoding.
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478' +
      '9c620001000005000100d10a2db40000000049454e44ae426082',
    'hex'
  );

  it('returns image files as base64-encoded bytes that round-trip exactly', async () => {
    const rootPath = await createTempProject();
    try {
      await writeFile(join(rootPath, 'logo.png'), pngBytes);

      const service = new LocalProjectControlService(createLogger());
      const result = await service.readProjectFileAsync(rootPath, 'logo.png');

      expect(result).not.toBeNull();
      expect(result?.encoding).toBe('base64');
      expect(result?.truncated).toBe(false);
      expect(Buffer.from(result?.content ?? '', 'base64').equals(pngBytes)).toBe(true);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('reads text files as utf8, even with image-like extensions handled as text (svg)', async () => {
    const rootPath = await createTempProject();
    try {
      await writeFile(join(rootPath, 'notes.md'), '# Hello\n');
      await writeFile(join(rootPath, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');

      const service = new LocalProjectControlService(createLogger());

      // Backward compat: text reads must omit `encoding` entirely so older
      // `.strict()`-schema clients keep accepting the payload under version skew.
      const text = await service.readProjectFileAsync(rootPath, 'notes.md');
      expect(text?.encoding).toBeUndefined();
      expect(text && 'encoding' in text).toBe(false);
      expect(text?.content).toBe('# Hello\n');

      // SVG is XML text, so it stays text rather than base64 binary.
      const svg = await service.readProjectFileAsync(rootPath, 'icon.svg');
      expect(svg?.encoding).toBeUndefined();
      expect(svg?.content).toContain('<svg');
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('limits resolved remote images on free workspaces without changing local or paid reads', async () => {
    const rootPath = await createTempProject();
    try {
      const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 65);
      await writeFile(join(rootPath, 'photo.png'), bytes);
      const service = new LocalProjectControlService(createLogger());
      const read = (remoteEntitlement?: () => Promise<boolean>) =>
        service.readProjectFileAsync(rootPath, 'photo.png', {
          maxBytes: bytes.length,
          remoteEntitlement,
        });
      expect(await read(async () => false)).toMatchObject({
        encoding: 'base64',
        truncated: true,
        content: '',
      });
      for (const result of [await read(), await read(async () => true)]) {
        expect(result?.truncated).toBe(false);
        expect(Buffer.from(result?.content ?? '', 'base64').equals(bytes)).toBe(true);
      }
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('marks oversized images truncated so callers can skip a partial blob', async () => {
    const rootPath = await createTempProject();
    try {
      const big = Buffer.concat([pngBytes, Buffer.alloc(64, 0)]);
      await writeFile(join(rootPath, 'big.png'), big);

      const service = new LocalProjectControlService(createLogger());
      const result = await service.readProjectFileAsync(rootPath, 'big.png', { maxBytes: 16 });

      expect(result?.encoding).toBe('base64');
      expect(result?.truncated).toBe(true);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});

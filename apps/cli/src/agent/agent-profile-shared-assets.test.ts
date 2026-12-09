import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { syncAgentProfileSharedAssets } from './agent-profile-shared-assets';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('syncAgentProfileSharedAssets', () => {
  it('links allowlisted Codex assets, excludes .system and credentials, and cleans up only Lody markers on disable', async () => {
    const root = await makeTempDir('lody-shared-assets-codex-');
    const hostHome = path.join(root, 'host-home');
    const profileDir = path.join(root, 'profile');
    const profileHome = path.join(profileDir, 'home');
    await mkdir(profileHome, { recursive: true, mode: 0o700 });

    await mkdir(path.join(hostHome, '.codex', 'skills', 'custom-skill'), { recursive: true });
    await mkdir(path.join(hostHome, '.codex', 'skills', '.system', 'builtin-skill'), {
      recursive: true,
    });
    await writeFile(path.join(hostHome, '.codex', 'AGENTS.md'), '# Host Codex Rules\n');
    await writeFile(path.join(hostHome, '.codex', 'auth.json'), '{"secret":true}');
    await writeFile(
      path.join(hostHome, '.codex', 'skills', 'custom-skill', 'SKILL.md'),
      '# Custom Skill\n'
    );
    await writeFile(
      path.join(hostHome, '.codex', 'skills', '.system', 'builtin-skill', 'SKILL.md'),
      '# System Skill\n'
    );

    // User-owned file inside profile home must never be overwritten or removed.
    await mkdir(path.join(profileHome, 'skills', 'native-skill'), { recursive: true });
    await writeFile(path.join(profileHome, 'skills', 'native-skill', 'SKILL.md'), 'native');

    await syncAgentProfileSharedAssets({
      agentType: 'codex',
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
    });

    const agentsLink = await lstat(path.join(profileHome, 'AGENTS.md'));
    expect(agentsLink.isSymbolicLink()).toBe(true);
    expect(await readlink(path.join(profileHome, 'AGENTS.md'))).toBe(
      path.join(hostHome, '.codex', 'AGENTS.md')
    );

    const skillLink = await lstat(path.join(profileHome, 'skills', 'custom-skill'));
    expect(skillLink.isSymbolicLink()).toBe(true);

    // System skills and credentials stay out of shared assets.
    await expect(lstat(path.join(profileHome, 'skills', '.system'))).rejects.toThrow();
    await expect(lstat(path.join(profileHome, 'auth.json'))).rejects.toThrow();

    // Markers live outside profileHome.
    const markerEntries = await readdir(path.join(profileDir, 'shared-asset-markers'));
    expect(markerEntries.length).toBe(2);

    await syncAgentProfileSharedAssets({
      agentType: 'codex',
      profileHome,
      profileDir,
      enabled: false,
      hostHomeDir: hostHome,
    });

    await expect(lstat(path.join(profileHome, 'AGENTS.md'))).rejects.toThrow();
    await expect(lstat(path.join(profileHome, 'skills', 'custom-skill'))).rejects.toThrow();
    expect(
      await readFile(path.join(profileHome, 'skills', 'native-skill', 'SKILL.md'), 'utf8')
    ).toBe('native');
    expect(await readdir(path.join(profileDir, 'shared-asset-markers'))).toEqual([]);
  });

  it('excludes Claude credentials and settings while sharing allowlisted directories without clobbering existing destinations', async () => {
    const root = await makeTempDir('lody-shared-assets-claude-');
    const hostHome = path.join(root, 'host-home');
    const profileDir = path.join(root, 'profile');
    const profileHome = path.join(profileDir, 'home');
    await mkdir(profileHome, { recursive: true, mode: 0o700 });

    await mkdir(path.join(hostHome, '.claude', 'skills'), { recursive: true });
    await mkdir(path.join(hostHome, '.claude', 'agents'), { recursive: true });
    await mkdir(path.join(hostHome, '.claude', 'commands'), { recursive: true });
    await writeFile(path.join(hostHome, '.claude', 'CLAUDE.md'), 'host claude');
    await writeFile(path.join(hostHome, '.claude', '.credentials.json'), 'secret');
    await writeFile(path.join(hostHome, '.claude', 'settings.json'), '{"theme":"dark"}');

    // Existing profile CLAUDE.md must win over host file.
    await writeFile(path.join(profileHome, 'CLAUDE.md'), 'profile-specific');

    await syncAgentProfileSharedAssets({
      agentType: 'claude',
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
    });

    expect(await readFile(path.join(profileHome, 'CLAUDE.md'), 'utf8')).toBe('profile-specific');
    expect((await lstat(path.join(profileHome, 'skills'))).isSymbolicLink()).toBe(true);
    expect((await lstat(path.join(profileHome, 'agents'))).isSymbolicLink()).toBe(true);
    expect((await lstat(path.join(profileHome, 'commands'))).isSymbolicLink()).toBe(true);
    await expect(lstat(path.join(profileHome, '.credentials.json'))).rejects.toThrow();
    await expect(lstat(path.join(profileHome, 'settings.json'))).rejects.toThrow();
  });

  it('links allowlisted MiniMax assets and excludes auth and config.yaml', async () => {
    const root = await makeTempDir('lody-shared-assets-minimax-');
    const hostHome = path.join(root, 'host-home');
    const profileDir = path.join(root, 'profile');
    const profileHome = path.join(profileDir, 'home');
    await mkdir(profileHome, { recursive: true, mode: 0o700 });

    await mkdir(path.join(hostHome, '.minimax', 'skills', 'custom-skill'), { recursive: true });
    await writeFile(path.join(hostHome, '.minimax', 'AGENTS.md'), '# Host MiniMax Rules\n');
    await writeFile(path.join(hostHome, '.minimax', 'auth'), '{"token":"secret"}');
    await writeFile(path.join(hostHome, '.minimax', 'config.yaml'), 'model: MiniMax-M1\n');

    await syncAgentProfileSharedAssets({
      agentType: 'minimax',
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
    });

    expect((await lstat(path.join(profileHome, 'AGENTS.md'))).isSymbolicLink()).toBe(true);
    expect((await lstat(path.join(profileHome, 'skills'))).isSymbolicLink()).toBe(true);
    await expect(lstat(path.join(profileHome, 'auth'))).rejects.toThrow();
    await expect(lstat(path.join(profileHome, 'config.yaml'))).rejects.toThrow();
  });

  it('uses Windows copy fallback on EPERM, updates clean copies, and preserves locally edited copies', async () => {
    const root = await makeTempDir('lody-shared-assets-copy-');
    const hostHome = path.join(root, 'host-home');
    const profileDir = path.join(root, 'profile');
    const profileHome = path.join(profileDir, 'home');
    await mkdir(path.join(hostHome, '.grok'), { recursive: true });
    await mkdir(profileHome, { recursive: true, mode: 0o700 });

    const hostAgentsPath = path.join(hostHome, '.grok', 'AGENTS.md');
    await writeFile(hostAgentsPath, 'v1 host rules');

    const symlinkKinds: Array<string | undefined> = [];
    const simulatedWindowsSymlink: typeof symlink = async (target, p, type) => {
      symlinkKinds.push(type);
      if (type === 'file') {
        const err = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        throw err;
      }
      return await symlink(target, p, 'dir');
    };

    await mkdir(path.join(hostHome, '.grok', 'skills'), { recursive: true });

    await syncAgentProfileSharedAssets({
      agentType: 'grok',
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
      platform: 'win32',
      createSymlink: simulatedWindowsSymlink,
    });

    expect(symlinkKinds).toContain('junction');
    expect(symlinkKinds).toContain('file');
    const destAgentsPath = path.join(profileHome, 'AGENTS.md');
    expect(await readFile(destAgentsPath, 'utf8')).toBe('v1 host rules');

    // Updating host source updates an unmodified copy.
    await writeFile(hostAgentsPath, 'v2 host rules updated');
    await syncAgentProfileSharedAssets({
      agentType: 'grok',
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
      platform: 'win32',
      createSymlink: simulatedWindowsSymlink,
    });
    expect(await readFile(destAgentsPath, 'utf8')).toBe('v2 host rules updated');

    // Editing the copied file inside the profile protects it from later overwrites or disable cleanup.
    await writeFile(destAgentsPath, 'edited in profile');
    await writeFile(hostAgentsPath, 'v3 host rules longer');
    await syncAgentProfileSharedAssets({
      agentType: 'grok',
      profileHome,
      profileDir,
      enabled: true,
      hostHomeDir: hostHome,
      platform: 'win32',
      createSymlink: simulatedWindowsSymlink,
    });
    expect(await readFile(destAgentsPath, 'utf8')).toBe('edited in profile');

    await syncAgentProfileSharedAssets({
      agentType: 'grok',
      profileHome,
      profileDir,
      enabled: false,
      hostHomeDir: hostHome,
      platform: 'win32',
      createSymlink: simulatedWindowsSymlink,
    });
    expect(await readFile(destAgentsPath, 'utf8')).toBe('edited in profile');
    const digest = createHash('sha256').update('AGENTS.md').digest('hex');
    await expect(
      lstat(path.join(profileDir, 'shared-asset-markers', `${digest}.json`))
    ).rejects.toThrow();
  });
});

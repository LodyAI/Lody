import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { installCommandShim, removeCommandShim } from './command-shim';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

it.skipIf(process.platform === 'win32')(
  'installer exposes lody on PATH via a marked shim and an idempotent profile block',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-shim-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const bin = path.join(home, '.local', 'bin');
    const service = path.join(root, 'service');
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(service, '#!/bin/sh\nprintf \'%s\\n\' "$*"\n', { mode: 0o700 });
    const env = {
      PATH: '/usr/bin',
      HOME: home,
      SHELL: '/bin/bash',
      LODY_DATA_DIR: path.join(root, 'data with spaces'),
    };
    const first = await installCommandShim(service, { env, home });
    const second = await installCommandShim(service, { env, home });
    expect(first).toMatchObject({ status: 'installed', pathModified: true, pathOnPath: false });
    expect(second).toMatchObject({ status: 'installed', pathModified: false, pathOnPath: false });
    const profile = await fs.readFile(path.join(home, '.profile'), 'utf8');
    expect(profile.match(/# Added by Lody installer/g)).toHaveLength(1);
    expect((await fs.readFile(path.join(bin, 'lody'), 'utf8')).split('\n')[1]).toBe(
      '# lody-managed-shim v1'
    );
    const result = await runCommandTextLegacy(
      {
        command: path.join(bin, 'lody'),
        args: ['--help', 'two words'],
        env: { ...process.env, ...env },
        check: 'exit-0',
      },
      {}
    );
    expect(result.stdout).toBe('--help two words\n');
    const sourced = await runCommandTextLegacy(
      {
        command: '/bin/sh',
        args: ['-c', `. ${path.join(home, '.profile')}; printf '%s\\n' "$PATH"`],
        env: { ...process.env, ...env },
        check: 'exit-0',
      },
      {}
    );
    expect(sourced.stdout.split(':')).toContain(bin);
  }
);

it.skipIf(process.platform === 'win32')(
  'installer never replaces or shadows a foreign lody',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-conflict-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const foreign = path.join(root, 'foreign');
    await fs.mkdir(foreign, { recursive: true });
    await fs.writeFile(path.join(foreign, 'lody'), '#!/bin/sh\n', { mode: 0o700 });
    const result = await installCommandShim('/tmp/service', {
      env: { PATH: foreign, HOME: home, SHELL: '/bin/bash' },
      home,
    });
    expect(result.status).toBe('conflict');
    await expect(fs.access(path.join(home, '.profile'))).rejects.toThrow();
    await expect(fs.access(path.join(home, '.local', 'bin', 'lody'))).rejects.toThrow();
  }
);

it.skipIf(process.platform === 'win32')(
  '--no-modify-path writes the shim without editing shell profiles',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-no-path-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const service = path.join(root, 'service');
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(service, '#!/bin/sh\n', { mode: 0o700 });
    const result = await installCommandShim(service, {
      noModifyPath: true,
      env: { PATH: '/usr/bin', HOME: home, SHELL: '/bin/bash' },
      home,
    });
    expect(result.status).toBe('installed');
    await expect(fs.access(path.join(home, '.profile'))).rejects.toThrow();
    await expect(fs.access(path.join(home, '.local', 'bin', 'lody'))).resolves.toBeUndefined();
  }
);

it.skipIf(process.platform === 'win32')(
  'uninstall removes the marked shim and exactly the profile lines the installer added',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-shim-remove-'));
    roots.push(root);
    const home = path.join(root, 'home');
    await fs.mkdir(path.join(home, '.config', 'fish', 'conf.d'), { recursive: true });
    const original = '# user settings\nexport EDITOR=vi';
    await fs.writeFile(path.join(home, '.profile'), original);
    await fs.writeFile(path.join(home, '.bashrc'), 'alias ll="ls -l"\n');
    const env = { PATH: '/usr/bin', HOME: home, SHELL: '/usr/bin/fish' };
    await installCommandShim(path.join(root, 'service'), { env, home });
    await installCommandShim(path.join(root, 'service'), {
      env: { ...env, SHELL: '/bin/bash' },
      home,
    });
    await fs.appendFile(path.join(home, '.bashrc'), 'export LATER=1\n');

    const removal = await removeCommandShim({
      env,
      home,
      platform: 'linux',
      service: path.join(root, 'service'),
      dataDir: path.join(home, '.lody'),
      defaultDataDir: true,
    });

    expect(removal.shim.status).toBe('removed');
    expect(removal.pathKept).toBeNull();
    expect(removal.pathRemoved.sort()).toEqual(
      [
        path.join(home, '.bashrc'),
        path.join(home, '.config', 'fish', 'conf.d', 'lody.fish'),
        path.join(home, '.profile'),
      ].sort()
    );
    await expect(fs.access(path.join(home, '.local', 'bin', 'lody'))).rejects.toThrow();
    expect(await fs.readFile(path.join(home, '.profile'), 'utf8')).toBe(`${original}\n`);
    expect(await fs.readFile(path.join(home, '.bashrc'), 'utf8')).toBe(
      'alias ll="ls -l"\nexport LATER=1\n'
    );
    await expect(
      fs.access(path.join(home, '.config', 'fish', 'conf.d', 'lody.fish'))
    ).rejects.toThrow();
  }
);

it.skipIf(process.platform === 'win32')(
  'uninstall keeps PATH lines other commands rely on and never deletes a foreign lody',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-shim-keep-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const bin = path.join(home, '.local', 'bin');
    await fs.mkdir(home, { recursive: true });
    const env = { PATH: '/usr/bin', HOME: home, SHELL: '/bin/sh' };
    await installCommandShim(path.join(root, 'service'), { env, home });
    await fs.writeFile(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    const profile = await fs.readFile(path.join(home, '.profile'), 'utf8');

    const removal = await removeCommandShim({
      env,
      home,
      platform: 'linux',
      service: path.join(root, 'service'),
      dataDir: path.join(home, '.lody'),
      defaultDataDir: true,
    });
    expect(removal).toMatchObject({
      shim: { status: 'removed' },
      pathRemoved: [],
      pathKept: { binDir: bin, files: [path.join(home, '.profile')] },
    });
    expect(await fs.readFile(path.join(home, '.profile'), 'utf8')).toBe(profile);

    await fs.writeFile(path.join(bin, 'lody'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
    expect(
      (
        await removeCommandShim({
          env,
          home,
          platform: 'linux',
          service: path.join(root, 'service'),
          dataDir: path.join(home, '.lody'),
          defaultDataDir: true,
        })
      ).shim.status
    ).toBe('preserved');
    expect(await fs.readFile(path.join(bin, 'lody'), 'utf8')).toContain('echo mine');
  }
);

it('Windows uninstall removes the user PATH entry only when the installer recorded adding it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-shim-win-'));
  roots.push(root);
  const home = path.join(root, 'home');
  await fs.mkdir(home, { recursive: true });
  const removed: string[] = [];
  const removeWindowsPath = async (directory: string) => (removed.push(directory), true);
  const env = { PATH: '', XDG_BIN_HOME: path.join(home, 'bin') };

  const unrecorded = await removeCommandShim(
    {
      env,
      home,
      platform: 'win32',
      service: 'C:\\lody\\service.exe',
      dataDir: home,
      defaultDataDir: true,
    },
    { removeWindowsPath }
  );
  expect(unrecorded.pathRemoved).toEqual([]);
  expect(removed).toEqual([]);

  const recorded = await removeCommandShim(
    {
      env,
      home,
      platform: 'win32',
      service: 'C:\\lody\\service.exe',
      dataDir: home,
      defaultDataDir: true,
      windowsPathAdded: true,
    },
    { removeWindowsPath }
  );
  expect(recorded.pathRemoved).toEqual(['user PATH']);
  expect(removed).toEqual([path.join(home, 'bin')]);
});

it.skipIf(process.platform === 'win32')(
  'uninstall removes only the shim of its own data directory, never another profile’s',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-command-shim-profiles-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const bin = path.join(home, '.local', 'bin');
    await fs.mkdir(home, { recursive: true });
    const env = { PATH: '/usr/bin', HOME: home, SHELL: '/bin/sh' };
    const defaultData = path.join(home, '.lody');
    const customData = path.join(root, 'custom');
    const service = (dataDir: string) => path.join(dataDir, 'daemon-managed', 'service');
    const asDefault = {
      env,
      home,
      platform: 'linux' as const,
      service: service(defaultData),
      dataDir: defaultData,
      defaultDataDir: true,
    };
    const asCustom = {
      env: { ...env, LODY_DATA_DIR: `${customData}/` },
      home,
      platform: 'linux' as const,
      service: service(customData),
      dataDir: customData,
      defaultDataDir: false,
    };

    await installCommandShim(service(customData), { env: asCustom.env, home });
    const profile = await fs.readFile(path.join(home, '.profile'), 'utf8');
    const other = await removeCommandShim(asDefault);
    expect(other).toEqual({
      shim: { path: path.join(bin, 'lody'), status: 'other-install' },
      pathRemoved: [],
      pathKept: { binDir: bin, files: [path.join(home, '.profile')] },
    });
    expect(await fs.readFile(path.join(home, '.profile'), 'utf8')).toBe(profile);
    expect(await fs.readFile(path.join(bin, 'lody'), 'utf8')).toContain(customData);

    expect((await removeCommandShim(asCustom)).shim.status).toBe('removed');

    await installCommandShim(service(defaultData), { env, home });
    expect((await removeCommandShim(asCustom)).shim.status).toBe('other-install');
    expect((await removeCommandShim(asDefault)).shim.status).toBe('removed');
  }
);

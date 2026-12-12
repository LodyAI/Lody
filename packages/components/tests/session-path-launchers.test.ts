import { describe, expect, it } from 'vitest';
import { pathLauncherPreferenceSchema } from '../src/lib/local-storage-cache';
import {
  buildPathLauncherLaunchInput,
  buildPathLauncherProbes,
  getAvailablePathLauncherOptions,
  getCustomPathLauncherOptionId,
  peekAvailablePathLaunchers,
  probePathLaunchersCached,
  type CustomPathLauncher,
} from '../src/lib/session-path-launchers';

describe('getAvailablePathLauncherOptions', () => {
  it('shows custom command launchers only in Electron', () => {
    const customLaunchers: CustomPathLauncher[] = [
      { id: 'phpstorm', label: 'PhpStorm', commandTemplate: 'open -a "PhpStorm" {path}' },
    ];

    expect(
      getAvailablePathLauncherOptions({
        customLaunchers,
        isElectron: true,
        platform: 'darwin',
      }).some((launcher) => launcher.kind === 'custom' && launcher.label === 'PhpStorm')
    ).toBe(true);

    expect(
      getAvailablePathLauncherOptions({
        customLaunchers,
        isElectron: false,
        platform: 'darwin',
      }).some((launcher) => launcher.kind === 'custom')
    ).toBe(false);
  });
});

describe('custom path launcher command templates', () => {
  it('builds command launch inputs without shell splitting the path', () => {
    const launcher: CustomPathLauncher = {
      id: 'code-insiders',
      label: 'Code Insiders',
      commandTemplate: 'code-insiders --reuse-window {path}',
    };

    expect(
      buildPathLauncherLaunchInput(
        {
          ...launcher,
          kind: 'custom',
          launcherId: getCustomPathLauncherOptionId(launcher.id),
        },
        '/Users/me/My Project'
      )
    ).toEqual({
      kind: 'command',
      command: {
        command: 'code-insiders',
        args: ['--reuse-window', '/Users/me/My Project'],
      },
      targetPath: '/Users/me/My Project',
      label: 'Code Insiders',
    });
  });
});

describe('built-in path launchers', () => {
  it.each(['darwin', 'linux', 'win32'])(
    'opens a Delta worktree on %s with the path as one argument',
    (platform) => {
      const options = getAvailablePathLauncherOptions({
        customLaunchers: [],
        isElectron: true,
        platform,
      });
      const delta = options.find(
        (launcher) => launcher.kind === 'builtin' && launcher.id === 'delta'
      );
      expect(delta).toBeDefined();
      const targetPath =
        platform === 'win32' ? 'C:\\code\\My Project' : '/tmp/My Project; $(echo example)';
      const input = buildPathLauncherLaunchInput(delta!, targetPath, platform);
      expect(input).toEqual({
        kind: 'command',
        command: { command: 'delta', args: ['open', targetPath] },
        targetPath,
        label: 'Delta',
      });
      expect(buildPathLauncherProbes([delta!], targetPath, platform)).toEqual([
        { launcherId: 'delta', targetPath, targetKind: 'directory' },
      ]);
      expect(
        pathLauncherPreferenceSchema.parse({ selectedLauncherId: 'delta' }).selectedLauncherId
      ).toBe('delta');
      expect(
        getAvailablePathLauncherOptions({
          customLaunchers: [],
          isElectron: false,
          platform,
        }).some((launcher) => launcher.kind === 'builtin' && launcher.id === 'delta')
      ).toBe(false);
    }
  );

  const getEditor = (id: string, platform: string) =>
    getAvailablePathLauncherOptions({ customLaunchers: [], isElectron: true, platform }).find(
      (launcher) => launcher.kind === 'builtin' && launcher.id === id
    );

  it('opens VS Code in a new window via its CLI on macOS', () => {
    const vscode = getEditor('vscode', 'darwin');
    expect(vscode).toBeDefined();
    expect(buildPathLauncherLaunchInput(vscode!, '/Users/me/My Project', 'darwin')).toEqual({
      kind: 'command',
      command: { command: 'code', args: ['-n', '/Users/me/My Project'] },
      fallbackCommands: [
        { command: '/usr/local/bin/code', args: ['-n', '/Users/me/My Project'] },
        {
          command: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
          args: ['-n', '/Users/me/My Project'],
        },
      ],
      fallbackUrl: 'vscode://file/Users/me/My%20Project/?windowId=_blank',
      targetPath: '/Users/me/My Project',
      label: 'VS Code',
    });
  });

  it('keeps a DMG file URL distinct from a directory URL', () => {
    const vscode = getEditor('vscode', 'darwin');
    expect(
      buildPathLauncherLaunchInput(vscode!, '/tmp/My Build/Lody.dmg', 'darwin', 'file')
    ).toMatchObject({
      fallbackUrl: 'vscode://file/tmp/My%20Build/Lody.dmg?windowId=_blank',
    });
  });

  it('opens Cursor in a new window via its CLI on Linux', () => {
    const cursor = getEditor('cursor', 'linux');
    expect(buildPathLauncherLaunchInput(cursor!, '/home/me/project', 'linux')).toEqual({
      kind: 'command',
      command: { command: 'cursor', args: ['-n', '/home/me/project'] },
      fallbackCommands: [
        { command: '/usr/bin/cursor', args: ['-n', '/home/me/project'] },
        { command: '/opt/cursor/cursor', args: ['-n', '/home/me/project'] },
      ],
      targetPath: '/home/me/project',
      label: 'Cursor',
    });
  });

  it('opens See through its shell command so an open folder comes forward', () => {
    const see = getEditor('see', 'darwin');
    expect(see).toBeDefined();
    expect(buildPathLauncherLaunchInput(see!, '/Users/me/My Project', 'darwin', 'file')).toEqual({
      kind: 'command',
      command: { command: 'see', args: ['/Users/me/My Project'] },
      fallbackCommands: [
        { command: '/Applications/See.app/Contents/MacOS/See', args: ['/Users/me/My Project'] },
      ],
      targetPath: '/Users/me/My Project',
      label: 'See',
    });
  });

  it.each(['linux', 'win32'])('keeps the See path in one argument on %s', (platform) => {
    const see = getEditor('see', platform);
    expect(see).toBeDefined();
    const targetPath =
      platform === 'win32' ? 'C:\\code\\My Project' : '/tmp/My Project; $(echo example)';
    const input = buildPathLauncherLaunchInput(see!, targetPath, platform, 'file');
    expect(input).toEqual({
      kind: 'command',
      command: { command: 'see', args: [targetPath] },
      targetPath,
      label: 'See',
    });
    // A stored selection survives the reload that first reads the launcher list.
    expect(
      pathLauncherPreferenceSchema.parse({ selectedLauncherId: 'see' }).selectedLauncherId
    ).toBe('see');
  });

  it('opens Zed without a new-window flag so it focuses an already-open worktree', () => {
    const zed = getEditor('zed', 'linux');
    expect(zed).toBeDefined();
    expect(buildPathLauncherLaunchInput(zed!, '/home/me/project', 'linux')).toEqual({
      kind: 'command',
      command: { command: 'zed', args: ['/home/me/project'] },
      fallbackCommands: [
        { command: '/usr/bin/zed', args: ['/home/me/project'] },
        { command: '/usr/local/bin/zed', args: ['/home/me/project'] },
      ],
      targetPath: '/home/me/project',
      label: 'Zed',
    });
  });

  it('exposes no built-in launchers on the web (desktop bridge only)', () => {
    expect(
      getAvailablePathLauncherOptions({
        customLaunchers: [],
        isElectron: false,
        platform: 'darwin',
      })
    ).toEqual([]);
  });

  it('isolates cross-OS and non-absolute paths from the local path-launcher probe cache', async () => {
    let calls = 0;
    const probe = async ({
      launchers,
    }: {
      launchers: Array<{ launcherId: string; targetPath: string }>;
    }) => {
      calls += 1;
      const targetPath = launchers[0]?.targetPath ?? '';
      return { availableIds: targetPath.startsWith('/') ? ['vscode'] : [] };
    };

    const windowsProbe = [
      { launcherId: 'vscode', targetPath: 'C:\\Users\\alice\\repo', targetKind: 'directory' as const },
    ];
    const posixProbeA = [
      { launcherId: 'vscode', targetPath: '/Users/alice/repo-a', targetKind: 'directory' as const },
    ];
    const posixProbeB = [
      { launcherId: 'vscode', targetPath: '/Users/alice/repo-b', targetKind: 'directory' as const },
    ];

    expect([...(await probePathLaunchersCached(probe, windowsProbe))]).toEqual([]);
    expect(peekAvailablePathLaunchers(posixProbeA)).toBeUndefined();
    expect([...(await probePathLaunchersCached(probe, posixProbeA))]).toEqual(['vscode']);
    // Sibling local POSIX sessions reuse the warm cache entry without re-probing.
    expect([...(peekAvailablePathLaunchers(posixProbeB) ?? [])]).toEqual(['vscode']);
    expect([...(await probePathLaunchersCached(probe, posixProbeB))]).toEqual(['vscode']);
    expect(calls).toBe(2);
  });
});

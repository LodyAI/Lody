import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRyugiHostsConfigEnv } from './ryugi-host';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ryugi-host', () => {
  it('writes a Lody-owned hosts.json and carries over non-conflicting user hosts read-only', () => {
    const root = makeTempDir('lody-ryugi-host-');
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const userConfigPath = path.join(homeDir, '.config', 'ryugi', 'config.json');
    fs.mkdirSync(path.dirname(userConfigPath), { recursive: true });
    const originalUserConfig = `${JSON.stringify(
      {
        theme: 'dark',
        hosts: {
          other: {
            env: 'OTHER_TOOL_SESSION',
            agent: 'OtherTool',
            command: ['/usr/local/bin/other-deliver'],
            timeoutMs: 8000,
          },
        },
      },
      null,
      2
    )}\n`;
    fs.writeFileSync(userConfigPath, originalUserConfig, 'utf8');

    const env: NodeJS.ProcessEnv = { LODY_SESSION_ID: 'session-abc-123' };
    const resultPath = applyRyugiHostsConfigEnv(env, {
      platform: 'darwin',
      dataDir,
      homeDir,
      command: ['/opt/lody/bin/lody', 'session', 'inbox', 'deliver', '--source', 'artideck'],
      hostProcessEnv: {},
    });

    const expectedPath = path.join(dataDir, 'ryugi', 'hosts.json');
    expect(resultPath).toBe(expectedPath);
    expect(env.RYUGI_HOSTS_CONFIG).toBe(expectedPath);
    expect(fs.readFileSync(userConfigPath, 'utf8')).toBe(originalUserConfig);

    const written = JSON.parse(fs.readFileSync(expectedPath, 'utf8')) as {
      theme: string;
      hosts: Record<string, unknown>;
    };
    expect(written.theme).toBe('dark');
    expect(written.hosts.other).toEqual({
      env: 'OTHER_TOOL_SESSION',
      agent: 'OtherTool',
      command: ['/usr/local/bin/other-deliver'],
      timeoutMs: 8000,
    });
    expect(written.hosts.lody).toEqual({
      env: 'LODY_SESSION_ID',
      agent: 'Lody',
      command: ['/opt/lody/bin/lody', 'session', 'inbox', 'deliver', '--source', 'artideck'],
      timeoutMs: 15_000,
    });
  });

  it('falls back read-only to ~/.config/artideck/config.json when ~/.config/ryugi/config.json is absent', () => {
    const root = makeTempDir('lody-artideck-host-');
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const artideckConfigPath = path.join(homeDir, '.config', 'artideck', 'config.json');
    fs.mkdirSync(path.dirname(artideckConfigPath), { recursive: true });
    fs.writeFileSync(
      artideckConfigPath,
      JSON.stringify({
        hosts: {
          other: {
            env: 'OTHER_TOOL_SESSION',
            agent: 'OtherTool',
            command: ['/usr/local/bin/other-deliver'],
          },
        },
      }),
      'utf8'
    );

    const env: NodeJS.ProcessEnv = { LODY_SESSION_ID: 'session-artideck-1' };
    const resultPath = applyRyugiHostsConfigEnv(env, {
      platform: 'darwin',
      dataDir,
      homeDir,
      command: ['/opt/lody/bin/lody', 'session', 'inbox', 'deliver', '--source', 'artideck'],
      hostProcessEnv: {},
    });

    expect(resultPath).toBe(path.join(dataDir, 'ryugi', 'hosts.json'));
    expect(env.RYUGI_HOSTS_CONFIG).toBe(resultPath);
    const written = JSON.parse(fs.readFileSync(resultPath!, 'utf8')) as {
      hosts: Record<string, unknown>;
    };
    expect(written.hosts.other).toBeDefined();
    expect(written.hosts.lody).toBeDefined();
  });

  it.each([
    {
      label: 'user defines hosts.lody',
      hosts: { lody: { env: 'USER_LODY_SESSION', command: ['/usr/local/bin/user-lody'] } },
      env: { LODY_SESSION_ID: 'session-123' },
    },
    {
      label: 'user custom host matches an env var present in the session',
      hosts: { mux: { env: 'MUX_SESSION_ID', command: ['/usr/local/bin/mux-deliver'] } },
      env: { LODY_SESSION_ID: 'session-123', MUX_SESSION_ID: 'mux-42' },
    },
  ])('yields without writing hosts.json when $label', ({ hosts, env }) => {
    const root = makeTempDir('lody-ryugi-conflict-');
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const userConfigPath = path.join(homeDir, '.config', 'ryugi', 'config.json');
    fs.mkdirSync(path.dirname(userConfigPath), { recursive: true });
    fs.writeFileSync(userConfigPath, JSON.stringify({ hosts }), 'utf8');

    const sessionEnv: NodeJS.ProcessEnv = { ...env };
    const resultPath = applyRyugiHostsConfigEnv(sessionEnv, {
      platform: 'darwin',
      dataDir,
      homeDir,
      command: ['/opt/lody/bin/lody', 'session', 'inbox', 'deliver', '--source', 'ryugi'],
      hostProcessEnv: {},
    });

    expect(resultPath).toBeUndefined();
    expect(sessionEnv.RYUGI_HOSTS_CONFIG).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'ryugi', 'hosts.json'))).toBe(false);
  });

  it('does not mistake Lody managed hosts.json in RYUGI_HOSTS_CONFIG for a user conflict', () => {
    const root = makeTempDir('lody-ryugi-nested-');
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const expectedPath = path.join(dataDir, 'ryugi', 'hosts.json');
    const opts = {
      platform: 'darwin' as const,
      dataDir,
      homeDir,
      command: ['/opt/lody/bin/lody', 'session', 'inbox', 'deliver', '--source', 'ryugi'],
      hostProcessEnv: {},
    };

    const firstEnv: NodeJS.ProcessEnv = { LODY_SESSION_ID: 'session-1' };
    expect(applyRyugiHostsConfigEnv(firstEnv, opts)).toBe(expectedPath);

    const nestedEnv: NodeJS.ProcessEnv = {
      LODY_SESSION_ID: 'session-2',
      RYUGI_HOSTS_CONFIG: expectedPath,
    };
    expect(applyRyugiHostsConfigEnv(nestedEnv, opts)).toBe(expectedPath);
    expect(nestedEnv.RYUGI_HOSTS_CONFIG).toBe(expectedPath);
  });

  it('writes runtime-appropriate delivery commands for Node, Electron-embedded, and SEA runtimes', () => {
    const socketPath = '/tmp/lody-test/run/control.sock';
    const readCommand = (options: Parameters<typeof applyRyugiHostsConfigEnv>[1]) => {
      const root = makeTempDir('lody-ryugi-cmd-');
      const dataDir = path.join(root, 'data');
      const homeDir = path.join(root, 'home');
      const filePath = applyRyugiHostsConfigEnv(
        { LODY_SESSION_ID: 'session-cmd' },
        { platform: 'darwin', dataDir, homeDir, socketPath, ...options }
      );
      expect(filePath).toBeDefined();
      const parsed = JSON.parse(fs.readFileSync(filePath!, 'utf8')) as {
        hosts: { lody: { command: string[] } };
      };
      return parsed.hosts.lody.command;
    };

    expect(
      readCommand({
        execPath: '/usr/local/bin/node',
        cliEntry: '/opt/lody/dist/index.js',
        electronRunAsNode: false,
        seaContext: null,
      })
    ).toEqual([
      '/usr/local/bin/node',
      '/opt/lody/dist/index.js',
      'session',
      'inbox',
      'deliver',
      '--source',
      'artideck',
      '--socket',
      socketPath,
    ]);

    expect(
      readCommand({
        execPath:
          '/Applications/Lody.app/Contents/Frameworks/Lody Helper.app/Contents/MacOS/Lody Helper',
        cliEntry: '/Applications/Lody.app/Contents/Resources/cli/index.js',
        electronRunAsNode: true,
        seaContext: null,
      })
    ).toEqual([
      '/usr/bin/env',
      'ELECTRON_RUN_AS_NODE=1',
      '/Applications/Lody.app/Contents/Frameworks/Lody Helper.app/Contents/MacOS/Lody Helper',
      '/Applications/Lody.app/Contents/Resources/cli/index.js',
      'session',
      'inbox',
      'deliver',
      '--source',
      'artideck',
      '--socket',
      socketPath,
    ]);

    const seaRoot = makeTempDir('lody-ryugi-sea-');
    const capsulePath = path.join(seaRoot, 'lody');
    fs.writeFileSync(capsulePath, '', 'utf8');
    expect(
      readCommand({
        publishedManagedService: null,
        seaContext: {
          capsulePath,
          nodePath: path.join(seaRoot, 'node'),
          releaseDir: path.join(seaRoot, 'release'),
          metadata: {
            format: 1,
            product: 'lody-oss',
            distribution: 'lody-oss',
            version: '1.0.0',
            channel: 'stable',
            platform: 'darwin-arm64',
            serviceProtocol: 1,
            payloadSha256: 'a'.repeat(64),
            node: { sha256: 'b'.repeat(64), size: 1, version: '26.13.0' },
          },
        },
      })
    ).toEqual([
      capsulePath,
      'session',
      'inbox',
      'deliver',
      '--source',
      'artideck',
      '--socket',
      socketPath,
    ]);
  });
});

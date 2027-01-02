import * as nodeFs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));
import {
  ACP_EXTENSION_DSH_QUERY_PATH_ENV,
  ACP_EXTENSION_DSH_SESSION_ROOT_ENV,
} from 'acp-extension-dsh/profile';
import { REGISTRY_ACP_AGENTS, CODEX_PROFILE_LEGACY_LAUNCH_GUARD } from '@lody/shared';
import { spawn } from 'node:child_process';

import {
  expandHomePath,
  getAcpCapabilitySourceVersion,
  mergeACPProcessEnv,
  mergeLoginShellEnv,
  normalizeAgentProcessEnv,
  resolveACPSetting,
  resolveExpectedAcpCapabilitySourceVersion,
  resolveBuiltinAuthenticationProcessLaunch,
  resolveBuiltinACPSetting,
  resolveACPProcessLaunchAsync,
  resolveRegistryAgentACPSetting,
  resolveRegistryNpxPackage,
  withDefaultAcpPathEntries,
} from '../src/agent/setting';
import {
  BUILTIN_CLAUDE_CAPABILITY_SOURCE_VERSION,
  BUILTIN_CODEX_CAPABILITY_SOURCE_VERSION,
  BUILTIN_GROK_CAPABILITY_SOURCE_VERSION,
  BUILTIN_KIMI_CAPABILITY_SOURCE_VERSION,
} from '../src/agent/managed-agent-runtime';
import * as managedRuntime from '../src/agent/managed-agent-runtime';
import * as managedRuntimeUpdates from '../src/agent/managed-runtime-update-coordinator';
import { parseNpxPackageSpecFromArgs } from '../src/agent/npx-cache';
import {
  DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION,
  DEEPSEEK_HARNESS_HOME_ENV,
  DEEPSEEK_HARNESS_VERSION,
} from '../src/agent/deepseek-harness-runtime';
import { getGhShimHostBinDir, prependGhShimBinDirToPath } from '../src/lib/gh-shim-script';

function getRegistryAgent(agentType: string) {
  const agent = REGISTRY_ACP_AGENTS.find((candidate) => candidate.id === agentType);
  if (!agent) {
    throw new Error(`Missing registry agent fixture: ${agentType}`);
  }
  return agent;
}

/**
 * Isolate both npx cache roots (the configured cache and `~/.npm/_npx`) so the source
 * version a Sorbet launch stamps never depends on what this machine happens to have
 * installed.
 */
async function withIsolatedNpxCache<T>(body: (cacheDir: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'lody-sorbet-npx-home-'));
  const cacheDir = join(home, 'npm-cache');
  vi.stubEnv('HOME', home);
  vi.stubEnv('npm_config_cache', cacheDir);
  try {
    return await body(cacheDir);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

/** The cache layout npx materializes for `npx -y @sorbetai/acp@alpha`. */
async function writeTaggedSorbetInstall(cacheDir: string, version: string): Promise<void> {
  const hashDir = join(cacheDir, '_npx', 'aa11');
  const packageDir = join(hashDir, 'node_modules', '@sorbetai', 'acp');
  await mkdir(join(packageDir, 'dist'), { recursive: true });
  await writeFile(
    join(hashDir, 'package.json'),
    JSON.stringify({ _npx: { packages: ['@sorbetai/acp@alpha'] } })
  );
  await writeFile(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@sorbetai/acp',
      version,
      bin: { 'sorbet-acp': 'dist/stdio-cli.js' },
    })
  );
  await writeFile(join(packageDir, 'dist', 'stdio-cli.js'), '');
}

describe('resolveBuiltinACPSetting', () => {
  it('keeps the managed-profile legacy guard on both native login and ACP launch, so neither can use global auth', async () => {
    const input = {
      cliType: 'builtin' as const,
      agentType: 'codex',
      runtimeOverrides: { codexPath: CODEX_PROFILE_LEGACY_LAUNCH_GUARD },
    };
    const login = await resolveBuiltinAuthenticationProcessLaunch({ ...input, action: 'login' });
    expect(login?.command).toContain(CODEX_PROFILE_LEGACY_LAUNCH_GUARD);
    expect(() => spawn(login!.command, login!.args)).toThrow();
    const acp = await resolveACPProcessLaunchAsync(input);
    expect(acp.env?.CODEX_PATH).toContain(CODEX_PROFILE_LEGACY_LAUNCH_GUARD);
    expect(() => spawn(acp.env!.CODEX_PATH!, ['app-server'])).toThrow();
  });
  it('requires the current extension-aware Pi runtime and keys the selected catalog', async () => {
    const support = vi
      .spyOn(managedRuntime, 'PI_EXTENSIONS_SUPPORTED', 'get')
      .mockReturnValue(true);
    const manager = vi.spyOn(managedRuntime, 'getManagedAgentRuntimeManager').mockReturnValue({
      ensureCurrentRuntime: async () => ({
        runtimeName: 'pi',
        version: '0.2.0',
        platformArch: 'node',
        command: '/managed/pi/index.js',
      }),
      resolveRuntimeForLaunch: async () => {
        throw new Error('Older fallback must not be used');
      },
    } as ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>);
    try {
      const input = {
        cliType: 'builtin' as const,
        agentType: 'pi',
        runtimeOverrides: { piExtensions: ['/fixture/plugin.ts'] },
      };
      expect(await resolveACPProcessLaunchAsync(input)).toEqual({
        command: process.execPath,
        args: ['/managed/pi/index.js', '-e', '/fixture/plugin.ts'],
        env: { LODY_PI_PATH: '' },
        capabilitySourceVersion:
          'builtin-pi:0.2.0+override:{"piExtensions":["/fixture/plugin.ts"]}',
      });
      support.mockReturnValue(false);
      await expect(resolveACPProcessLaunchAsync(input)).rejects.toThrow(
        'does not support selected extensions'
      );
    } finally {
      manager.mockRestore();
      support.mockRestore();
    }
  });
  it('forwards a user Pi binary to the adapter via LODY_PI_PATH and drops it for other agents', async () => {
    const manager = vi.spyOn(managedRuntime, 'getManagedAgentRuntimeManager').mockReturnValue({
      resolveRuntimeForLaunch: async () => ({
        runtimeName: 'pi',
        version: '0.2.0',
        platformArch: 'node',
        command: '/managed/pi/index.js',
      }),
      ensureCurrentRuntime: async () => {
        throw new Error('ensureCurrentRuntime must not be used without extensions');
      },
    } as ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>);
    try {
      const acp = await resolveACPProcessLaunchAsync({
        cliType: 'builtin' as const,
        agentType: 'pi',
        runtimeOverrides: { piPath: '/fixture/user-pi' },
      });
      expect(acp.command).toBe(process.execPath);
      expect(acp.args).toEqual(['/managed/pi/index.js']);
      expect(acp.env).toEqual({ LODY_PI_PATH: '/fixture/user-pi' });
      expect(acp.capabilitySourceVersion).toBe(
        'builtin-pi:0.2.0+override:{"piPath":"/fixture/user-pi"}'
      );
      const withoutOverride = await resolveACPProcessLaunchAsync({
        cliType: 'builtin' as const,
        agentType: 'pi',
      });
      // Empty string shadows inherited LODY_PI_PATH values.
      expect(withoutOverride.env).toEqual({ LODY_PI_PATH: '' });
    } finally {
      manager.mockRestore();
    }
  });
  it('keeps legacy Pi runnable outside the catalog until confirmation', () => {
    expect(REGISTRY_ACP_AGENTS.some((agent) => agent.id === 'pi-acp')).toBe(false);
    const launch = resolveACPSetting({ cliType: 'registry', agentType: 'pi-acp' });
    expect(launch.exec.args).toContain('pi-acp@0.0.33');
  });

  it('launches the downloaded Pi closure with Node and its actual capability version', async () => {
    const manager = vi.spyOn(managedRuntime, 'getManagedAgentRuntimeManager').mockReturnValue({
      resolveRuntimeForLaunch: async () => ({
        runtimeName: 'pi',
        version: '0.1.0-local',
        targetVersion: '0.1.0-local',
        platformArch: 'node',
        command: '/managed/pi/package/dist/index.js',
        updateAvailable: false,
      }),
    } as ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>);
    try {
      expect(await resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'pi' })).toEqual({
        command: process.execPath,
        args: ['/managed/pi/package/dist/index.js'],
        env: { LODY_PI_PATH: '' },
        capabilitySourceVersion: 'builtin-pi:0.1.0-local',
      });
    } finally {
      manager.mockRestore();
    }
  });
  it('requires the async launcher for managed builtin runtimes', () => {
    expect(() => resolveBuiltinACPSetting('claude')).toThrow(/resolveACPProcessLaunchAsync/);
    expect(() => resolveBuiltinACPSetting('codex')).toThrow(/resolveACPProcessLaunchAsync/);
    expect(() => resolveBuiltinACPSetting('kimi')).toThrow(/resolveACPProcessLaunchAsync/);
    expect(() => resolveBuiltinACPSetting('grok')).toThrow(/resolveACPProcessLaunchAsync/);
    expect(() => resolveBuiltinACPSetting('bub')).toThrow(/resolveACPProcessLaunchAsync/);
  });

  it('prepares the Magpie launch from Provider metadata without a private environment switch', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'lody-dsh-magpie-'));
    vi.stubEnv(DEEPSEEK_HARNESS_HOME_ENV, dshHome);
    const gateway = 'http://127.0.0.1:3425';
    const input = { cliType: 'builtin' as const, agentType: 'deepseek', magpieGatewayUrl: gateway };
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(
        url.endsWith('/api/hello')
          ? { name: 'magpie' }
          : { data: [{ id: 'synthetic/vision', modalities: { input: ['text', 'image'] } }] }
      )
    );
    try {
      const launch = await resolveACPProcessLaunchAsync(input);
      expect(launch.env).toMatchObject({
        DEEPSEEK_BASE_URL: `${gateway}/v1`,
        DEEPSEEK_API_KEY: 'magpie-lody',
      });
      expect(launch.env).not.toHaveProperty('LODY_MAGPIE_GATEWAY');
      expect(launch.capabilitySourceVersion).toBe(getAcpCapabilitySourceVersion(input));
      expect(launch.capabilitySourceVersion).toContain('+magpie-v2:');
      expect(launch.capabilitySourceVersion).not.toBe(
        getAcpCapabilitySourceVersion({ ...input, magpieGatewayUrl: 'http://127.0.0.1:3426' })
      );
      // The gateway catalog is a launch input, not an environment overlay: the
      // generated Harness layer has to declare the modalities it discovered.
      const profileDir = join(dshHome, 'profiles', 'lody-acp');
      const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'));
      const bundle = manifest.dsh.profile.bundles.find((name: string) =>
        name.startsWith('@lody/dsh-host-')
      );
      const generatedLayer = await readFile(
        join(profileDir, 'node_modules', bundle, 'cordis.patch.yml'),
        'utf8'
      );
      expect(generatedLayer).toContain('synthetic/vision');
      // The catalog lives inside the row's JavaScript source, so compare the
      // decoded expression instead of the YAML escaping around it.
      const row = generatedLayer.split('- id: llm-deepseek\n')[1]?.split('\n')[0] ?? '';
      const expression: unknown = JSON.parse(row.slice(row.indexOf('!!js ') + 5));
      expect(String(expression)).toContain('"inputModalities":["text","image"]');
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(dshHome, { recursive: true, force: true });
    }
  });

  it('keys builtin capability versions on the bundled adapter and managed runtime', () => {
    expect(getAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'codex' })).toBe(
      BUILTIN_CODEX_CAPABILITY_SOURCE_VERSION
    );
    expect(getAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'claude' })).toBe(
      BUILTIN_CLAUDE_CAPABILITY_SOURCE_VERSION
    );
    expect(getAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'kimi' })).toBe(
      BUILTIN_KIMI_CAPABILITY_SOURCE_VERSION
    );
    expect(getAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'grok' })).toBe(
      BUILTIN_GROK_CAPABILITY_SOURCE_VERSION
    );
    expect(
      getAcpCapabilitySourceVersion({
        cliType: 'builtin',
        agentType: 'codex',
        runtimeOverrides: { codexPath: '/opt/codex' },
      })
    ).toBe(`${BUILTIN_CODEX_CAPABILITY_SOURCE_VERSION}+override:{"codexPath":"/opt/codex"}`);
    expect(getAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'deepseek' })).toBe(
      DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION
    );
    const customDeepSeekEndpointVersion = getAcpCapabilitySourceVersion({
      cliType: 'builtin',
      agentType: 'deepseek',
      env: { DEEPSEEK_BASE_URL: 'https://gateway.example/v1' },
    });
    expect(customDeepSeekEndpointVersion).toMatch(
      new RegExp(
        `^${DEEPSEEK_HARNESS_CAPABILITY_SOURCE_VERSION.replaceAll('.', '\\.')}\\+endpoint:[a-f0-9]{12}$`
      )
    );
    expect(customDeepSeekEndpointVersion).not.toBe(
      getAcpCapabilitySourceVersion({
        cliType: 'builtin',
        agentType: 'deepseek',
        env: { DEEPSEEK_BASE_URL: 'https://other.example/v1' },
      })
    );
    expect(customDeepSeekEndpointVersion).not.toBe(
      getAcpCapabilitySourceVersion({
        cliType: 'builtin',
        agentType: 'deepseek',
        env: { DEEPSEEK_BASE_URL: ' https://gateway.example/v1' },
      })
    );
    expect(getAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'kimi' }, '0.36.0')).toBe(
      'builtin-kimi:0.36.0'
    );
  });

  it('launches DeepSeek Harness through the pinned profile launcher', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'lody-deepseek-harness-test-'));
    vi.stubEnv(DEEPSEEK_HARNESS_HOME_ENV, dshHome);
    vi.stubEnv('LODY_DATA_DIR', dshHome);
    try {
      const launch = await resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'deepseek',
        agentConfigId: 'synthetic-provider',
      });

      expect(launch.command).toBe('npx');
      expect(launch.args).not.toContain('--force');
      expect(launch.args).not.toContain('--legacy-peer-deps');
      expect(launch.args).toEqual(
        expect.arrayContaining([
          '--prefer-offline',
          '-y',
          '--package',
          `@deepseek-ai/dsh@${DEEPSEEK_HARNESS_VERSION}`,
          '--package',
          `@deepseek-ai/dsh-base@${DEEPSEEK_HARNESS_VERSION}`,
          '--package',
          `@deepseek-ai/dsh-agent-preset-registry@${DEEPSEEK_HARNESS_VERSION}`,
          '--package',
          `@deepseek-ai/dsh-mcp-client@${DEEPSEEK_HARNESS_VERSION}`,
          'node',
          '-e',
        ])
      );
      expect(launch.env?.LODY_DSH_NODE_EXECUTABLE).toBeUndefined();
      expect(parseNpxPackageSpecFromArgs(launch.args)).toEqual({
        name: '@deepseek-ai/dsh',
        version: DEEPSEEK_HARNESS_VERSION,
      });
      expect(launch.args).toContain(`@deepseek-ai/dsh@${DEEPSEEK_HARNESS_VERSION}`);
      expect(launch.env?.[ACP_EXTENSION_DSH_SESSION_ROOT_ENV]).toBe(join(dshHome, 'sessions'));
      expect(launch.env?.[ACP_EXTENSION_DSH_QUERY_PATH_ENV]).toBe(
        join(dshHome, 'sessions', 'session-query.db')
      );
      expect(launch.env?.[DEEPSEEK_HARNESS_HOME_ENV]).toBe(
        join(dshHome, 'dsh', 'providers', 'synthetic-provider')
      );

      const runtimeArgs: unknown = JSON.parse(
        Buffer.from(launch.env?.LODY_DSH_NODE_ARGS ?? '', 'base64').toString()
      );
      expect(runtimeArgs).toEqual(expect.arrayContaining(['--profile']));
      if (!Array.isArray(runtimeArgs)) throw new Error('Missing DSH runtime arguments');
      const profileFlag = runtimeArgs.indexOf('--profile');
      const profileName = runtimeArgs[profileFlag + 1];
      expect(profileName).toBeTruthy();
      const profileDir = join(launch.env![DEEPSEEK_HARNESS_HOME_ENV]!, 'profiles', profileName!);
      const packageJson = await readFile(join(profileDir, 'package.json'), 'utf8');
      expect(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe('[]\n');
      const bundle = JSON.parse(packageJson).dsh.profile.bundles.at(-1);
      const patch = await readFile(
        join(profileDir, 'node_modules', bundle, 'cordis.patch.yml'),
        'utf8'
      );
      expect(packageJson).toContain('@deepseek-ai/dsh-base');
      expect(patch).toContain('deepseek-acp.js');
      expect(patch).not.toContain("name: '@deepseek-ai/dsh-agent-spine-demo'");
      expect(patch).toContain("name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'");
      expect(patch).toContain('compression: zstd');
      expect(patch).toContain('defaultPreset: workspace-write');
      expect(patch).toContain('reasoningEffort: "max"');
      expect(patch).toContain('model: "deepseek-flash"');
    } finally {
      vi.unstubAllEnvs();
      await rm(dshHome, { recursive: true, force: true });
    }
  });

  it('launches the installed Sorbet runtime without registry access', async () => {
    await withIsolatedNpxCache(async () => {
      const launch = await resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'sorbet',
        extraArgs: ['--example'],
      });
      expect(launch).toEqual({
        command: process.execPath,
        args: [expect.stringContaining('stdio-cli.js'), '--no-session-title', '--example'],
        env: {
          SORBET_OBSERVABILITY_RECORDING: 'false',
          SORBET_OBSERVABILITY_CONFIG: '',
        },
        // The delivered connector remains fixed even with an empty npm cache.
        capabilitySourceVersion: 'builtin-sorbet:@sorbetai/acp@0.1.0-alpha.56+auth-discovery:1',
      });
      expect(
        await resolveExpectedAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'sorbet' })
      ).toBeUndefined();
    });
  });

  it('ignores stale npm cache installs when identifying the delivered connector', async () => {
    await withIsolatedNpxCache(async (cacheDir) => {
      await writeTaggedSorbetInstall(cacheDir, '0.1.0-alpha.6');
      const launch = await resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'sorbet',
      });
      expect(launch.capabilitySourceVersion).toBe(
        'builtin-sorbet:@sorbetai/acp@0.1.0-alpha.56+auth-discovery:1'
      );
      // A compatible running service may differ; always probe its capabilities.
      expect(
        await resolveExpectedAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'sorbet' })
      ).toBeUndefined();
    });
  });

  it('fails clearly when the installed Sorbet entry is missing', async () => {
    const exists = nodeFs.existsSync;
    const probe = vi
      .spyOn(nodeFs, 'existsSync')
      .mockImplementation((file) =>
        String(file).endsWith('/stdio-cli.js') ? false : exists(file)
      );
    try {
      await expect(
        resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'sorbet' })
      ).rejects.toThrow('Bundled Lody Agent runtime is missing (@sorbetai/acp@0.1.0-alpha.56).');
    } finally {
      probe.mockRestore();
    }
  });

  it("leaves Sorbet state at Sorbet's user-level directory instead of the Lody data directory", async () => {
    const previous = process.env.LODY_DATA_DIR;
    try {
      process.env.LODY_DATA_DIR = join(tmpdir(), 'lody-sorbet-profile-a');
      const first = await resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'sorbet' });
      const second = await resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'sorbet',
      });
      expect(first.env).not.toHaveProperty('SORBET_DATA_DIR');
      expect(second.env).toEqual(first.env);
      process.env.LODY_DATA_DIR = join(tmpdir(), 'lody-sorbet-profile-b');
      const other = await resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'sorbet' });
      expect(other.env).toEqual(first.env);
      expect(mergeACPProcessEnv(first, { SORBET_DATA_DIR: '/user/sorbet' }).SORBET_DATA_DIR).toBe(
        '/user/sorbet'
      );
    } finally {
      if (previous === undefined) delete process.env.LODY_DATA_DIR;
      else process.env.LODY_DATA_DIR = previous;
    }
  });

  it('launches the user-installed Dimcode without npx or automatic updates', async () => {
    for (const extraArgs of [undefined, ['--verbose']]) {
      const input = { cliType: 'builtin' as const, agentType: 'dimcode', extraArgs };
      const launch = await resolveACPProcessLaunchAsync(input);
      expect(launch).toEqual({
        command: 'dimcode',
        args: ['acp', ...(extraArgs ?? [])],
        env: { DIMCODE_DISABLE_AUTOUPDATE: '1', DIMCODE_AUTOUPDATE: '0' },
        capabilitySourceVersion: getAcpCapabilitySourceVersion(input),
      });
      expect(launch.capabilitySourceVersion).toBe('builtin-dimcode:local-acp');
      expect(mergeACPProcessEnv(launch, { DIMCODE_AUTOUPDATE: '1', PATH: '/user/bin' })).toEqual({
        PATH: '/user/bin',
        DIMCODE_DISABLE_AUTOUPDATE: '1',
        DIMCODE_AUTOUPDATE: '0',
      });
    }
    expect(() => resolveBuiltinACPSetting('dimcode')).toThrow(/resolveACPProcessLaunchAsync/);
  });

  it('starts only the bundled OMP adapter and leaves the local CLI and sign-in to the user', async () => {
    const input = { cliType: 'builtin' as const, agentType: 'omp' };
    const launch = await resolveACPProcessLaunchAsync(input);
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([expect.stringMatching(/[/\\]omp-acp\.js$/u)]);
    expect(launch.requiredUserCli).toBe('omp');
    expect(launch.capabilitySourceVersion).toBe('builtin-omp-acp:0.1.0+local-omp');
    expect(launch.capabilitySourceVersion).toBe(getAcpCapabilitySourceVersion(input));
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({ ...input, action: 'login' })
    ).rejects.toThrow('Unsupported builtin authentication type: omp');
  });

  it('launches MiniMax Code through the bundled compatibility adapter without managed downloads', async () => {
    for (const extraArgs of [undefined, ['--profile', 'work']]) {
      const input = { cliType: 'builtin' as const, agentType: 'minimax', extraArgs };
      const launch = await resolveACPProcessLaunchAsync(input);
      expect(launch.args[0]).toMatch(/minimax-acp\.js$/u);
      expect(launch.args.slice(1)).toEqual(extraArgs ?? []);
      expect(launch.capabilitySourceVersion).toBe(getAcpCapabilitySourceVersion(input));
      expect(launch.capabilitySourceVersion).toMatch(/^builtin-minimax-acp:[^+]+?\+local-mcode$/u);
    }
    expect(() => resolveBuiltinACPSetting('minimax')).toThrow(/resolveACPProcessLaunchAsync/);
  });

  it('launches Bub through the user-installed `bub acp` command', async () => {
    await expect(
      resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'bub',
      })
    ).resolves.toEqual({
      command: 'bub',
      args: ['acp'],
      capabilitySourceVersion: 'builtin-bub:acp',
    });

    await expect(
      resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'bub',
        extraArgs: ['--verbose'],
      })
    ).resolves.toEqual({
      command: 'bub',
      args: ['acp', '--verbose'],
      capabilitySourceVersion: 'builtin-bub:acp',
    });
  });

  it('launches an overridden Kimi executable in ACP login mode', async () => {
    await expect(
      resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'kimi',
        runtimeOverrides: { kimiPath: '/opt/kimi' },
        extraArgs: ['--login'],
      })
    ).resolves.toEqual({
      command: '/opt/kimi',
      args: ['acp', '--login'],
      env: {
        KIMI_CODE_NO_AUTO_UPDATE: '1',
      },
      capabilitySourceVersion: `${BUILTIN_KIMI_CAPABILITY_SOURCE_VERSION}+override:{"kimiPath":"/opt/kimi"}`,
    });
  });

  it.each([
    {
      agentType: 'claude',
      runtimeOverrides: { claudeCodeExecutable: '/opt/claude' },
      loginArgs: ['auth', 'login', '--claudeai'],
      statusArgs: ['auth', 'status', '--json'],
    },
    {
      agentType: 'codex',
      runtimeOverrides: { codexPath: '/opt/codex' },
      loginArgs: ['login', '--device-auth'],
      statusArgs: ['login', 'status'],
    },
  ])(
    'launches the official $agentType CLI for builtin login and status checks',
    async ({ agentType, runtimeOverrides, loginArgs, statusArgs }) => {
      await expect(
        resolveBuiltinAuthenticationProcessLaunch({
          cliType: 'builtin',
          agentType,
          runtimeOverrides,
          action: 'login',
        })
      ).resolves.toEqual({
        command: agentType === 'claude' ? '/opt/claude' : '/opt/codex',
        args: loginArgs,
      });
      await expect(
        resolveBuiltinAuthenticationProcessLaunch({
          cliType: 'builtin',
          agentType,
          runtimeOverrides,
          action: 'status',
        })
      ).resolves.toEqual({
        command: agentType === 'claude' ? '/opt/claude' : '/opt/codex',
        args: statusArgs,
      });
    }
  );

  it('never launches another provider for Pi authentication', async () => {
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'pi',
        action: 'status',
      })
    ).resolves.toBeNull();
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'pi',
        action: 'login',
      })
    ).rejects.toThrow('Configure Pi credentials');
  });

  it('uses Kimi ACP login and skips unsupported status probing', async () => {
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'kimi',
        runtimeOverrides: { kimiPath: '/opt/kimi' },
        action: 'login',
      })
    ).resolves.toEqual({
      command: '/opt/kimi',
      args: ['acp', '--login'],
      env: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
    });
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'kimi',
        runtimeOverrides: { kimiPath: '/opt/kimi' },
        action: 'status',
      })
    ).resolves.toBeNull();
  });

  it('launches Devin with the managed runtime and keys capabilities to the actual version', async () => {
    const manager = vi.spyOn(managedRuntime, 'getManagedAgentRuntimeManager').mockReturnValue({
      resolveRuntimeForLaunch: async () => ({
        runtimeName: 'devin',
        version: '3000.11.1',
        targetVersion: '3000.12.28',
        platformArch: 'darwin-arm64',
        command: '/managed/devin/bin/devin',
        updateAvailable: false,
      }),
    } as ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>);
    try {
      const launch = await resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'devin' });
      expect(launch).toEqual({
        command: process.execPath,
        args: [expect.stringMatching(/devin-acp\.js$/u)],
        env: { DEVIN_PATH: '/managed/devin/bin/devin' },
        capabilitySourceVersion: `builtin-devin-acp:${managedRuntime.DEVIN_ACP_ADAPTER_VERSION}+official-devin:3000.11.1`,
      });
      const overridden = await resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'devin',
        runtimeOverrides: { devinPath: '/custom/devin' },
      });
      expect(overridden.env).toEqual({ DEVIN_PATH: '/custom/devin' });
      expect(overridden.capabilitySourceVersion).toContain(
        '+override:{"devinPath":"/custom/devin"}'
      );
      expect(
        await resolveBuiltinAuthenticationProcessLaunch({
          cliType: 'builtin',
          agentType: 'devin',
          action: 'status',
        })
      ).toBeNull();
      await expect(
        resolveBuiltinAuthenticationProcessLaunch({
          cliType: 'builtin',
          agentType: 'devin',
          action: 'login',
        })
      ).rejects.toThrow('ACP authentication flow');
    } finally {
      manager.mockRestore();
    }
  });

  it('launches Grok ACP and device login through an overridden runtime', async () => {
    await expect(
      resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'grok',
        runtimeOverrides: { grokPath: '/opt/grok' },
      })
    ).resolves.toEqual({
      command: process.execPath,
      args: [expect.stringMatching(/grok-acp\.js$/u)],
      env: { GROK_PATH: '/opt/grok', GROK_DISABLE_AUTOUPDATER: '1' },
      capabilitySourceVersion: `${BUILTIN_GROK_CAPABILITY_SOURCE_VERSION}+override:{"grokPath":"/opt/grok"}`,
    });
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'grok',
        runtimeOverrides: { grokPath: '/opt/grok' },
        action: 'login',
      })
    ).resolves.toEqual({
      command: '/opt/grok',
      args: ['login', '--device-auth'],
      env: { GROK_DISABLE_AUTOUPDATER: '1' },
    });
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'grok',
        runtimeOverrides: { grokPath: '/opt/grok' },
        action: 'status',
      })
    ).resolves.toBeNull();
  });

  it('launches the managed Kimi module with the current Node executable', async () => {
    const resolveRuntimeForLaunch = vi.fn().mockResolvedValue({
      runtimeName: 'kimi-code',
      version: '0.36.0',
      targetVersion: '0.37.0',
      platformArch: 'node',
      command: '/managed/kimi/package/dist/main.mjs',
      updateAvailable: false,
    });
    const managerSpy = vi
      .spyOn(managedRuntime, 'getManagedAgentRuntimeManager')
      .mockReturnValue({ resolveRuntimeForLaunch } as ReturnType<
        typeof managedRuntime.getManagedAgentRuntimeManager
      >);
    try {
      await expect(
        resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'kimi' })
      ).resolves.toEqual({
        command: process.execPath,
        args: ['/managed/kimi/package/dist/main.mjs', 'acp'],
        env: {
          KIMI_CODE_NO_AUTO_UPDATE: '1',
        },
        capabilitySourceVersion: 'builtin-kimi:0.36.0',
      });
      expect(resolveRuntimeForLaunch).toHaveBeenCalledWith('kimi-code', {
        onProgress: undefined,
        signal: undefined,
      });
    } finally {
      managerSpy.mockRestore();
    }
  });

  describe('resolveExpectedAcpCapabilitySourceVersion', () => {
    const managedKimiInstallation = {
      runtimeName: 'kimi-code' as const,
      version: '0.36.0',
      targetVersion: '0.37.0',
      platformArch: 'node',
      command: '/managed/kimi/package/dist/main.mjs',
      updateAvailable: false,
    };

    const withManagedRuntimeManager = async <T>(
      manager: Partial<ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>>,
      run: () => Promise<T>
    ): Promise<T> => {
      const managerSpy = vi
        .spyOn(managedRuntime, 'getManagedAgentRuntimeManager')
        .mockReturnValue(
          manager as ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>
        );
      try {
        return await run();
      } finally {
        managerSpy.mockRestore();
      }
    };

    it('names the version a managed-runtime launch would stamp without resolving a launch', async () => {
      const resolveRuntimeForLaunch = vi.fn().mockResolvedValue(managedKimiInstallation);
      const getRuntimeStatus = vi.fn().mockResolvedValue({
        kind: 'installed',
        platformArch: 'node',
        version: managedKimiInstallation.version,
        targetVersion: managedKimiInstallation.targetVersion,
        command: managedKimiInstallation.command,
        updateAvailable: false,
      });
      const input = { cliType: 'builtin' as const, agentType: 'kimi' };

      const { expected, launched } = await withManagedRuntimeManager(
        { resolveRuntimeForLaunch, getRuntimeStatus },
        async () => ({
          expected: await resolveExpectedAcpCapabilitySourceVersion(input),
          launched: (await resolveACPProcessLaunchAsync(input)).capabilitySourceVersion,
        })
      );

      expect(expected).toBe(launched);
      expect(getRuntimeStatus).toHaveBeenCalledWith('kimi-code');
      expect(resolveRuntimeForLaunch).toHaveBeenCalledTimes(1);
    });

    it('refuses to name a version while the managed runtime is not installed', async () => {
      const getRuntimeStatus = vi
        .fn()
        .mockResolvedValue({ kind: 'not-installed', platformArch: 'node', version: '0.37.0' });

      await expect(
        withManagedRuntimeManager({ getRuntimeStatus }, () =>
          resolveExpectedAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'kimi' })
        )
      ).resolves.toBeUndefined();
    });

    it('keeps a runtime override off the managed-runtime path', async () => {
      const getRuntimeStatus = vi.fn();
      const input = {
        cliType: 'builtin' as const,
        agentType: 'kimi',
        runtimeOverrides: { kimiPath: '/opt/kimi' },
      };

      const { expected, launched } = await withManagedRuntimeManager(
        { getRuntimeStatus },
        async () => ({
          expected: await resolveExpectedAcpCapabilitySourceVersion(input),
          launched: (await resolveACPProcessLaunchAsync(input)).capabilitySourceVersion,
        })
      );

      expect(expected).toBe(launched);
      expect(getRuntimeStatus).not.toHaveBeenCalled();
    });

    it('matches a registry launch without consulting a managed runtime', async () => {
      const getRuntimeStatus = vi.fn();
      const input = { cliType: 'registry' as const, agentType: 'goose' };

      const { expected, launched } = await withManagedRuntimeManager(
        { getRuntimeStatus },
        async () => ({
          expected: await resolveExpectedAcpCapabilitySourceVersion(input),
          launched: (await resolveACPProcessLaunchAsync(input)).capabilitySourceVersion,
        })
      );

      expect(expected).toBe(launched);
      expect(getRuntimeStatus).not.toHaveBeenCalled();
    });

    it('refuses to name a Pi version when selected extensions would force a runtime update', async () => {
      const getRuntimeStatus = vi.fn().mockResolvedValue({
        kind: 'installed',
        platformArch: 'node',
        version: '0.1.0',
        targetVersion: '0.2.0',
        command: '/managed/pi/cli.js',
        updateAvailable: true,
      });

      // With extensions the launcher installs the target version before it
      // starts, so the installed 0.1.0 is not what a probe would run.
      await expect(
        withManagedRuntimeManager({ getRuntimeStatus }, () =>
          resolveExpectedAcpCapabilitySourceVersion({
            cliType: 'builtin',
            agentType: 'pi',
            runtimeOverrides: { piExtensions: ['/ext/one'] },
          })
        )
      ).resolves.toBeUndefined();
    });

    it('still queues a managed-runtime update when it answers from the installed version', async () => {
      const enqueue = vi.fn();
      const getRuntimeStatus = vi.fn().mockResolvedValue({
        kind: 'installed',
        platformArch: 'node',
        version: '0.36.0',
        targetVersion: '0.37.0',
        command: '/managed/kimi/package/dist/main.mjs',
        updateAvailable: true,
      });
      const coordinatorSpy = vi
        .spyOn(managedRuntimeUpdates, 'getManagedRuntimeUpdateCoordinator')
        .mockReturnValue({ enqueue } as unknown as ReturnType<
          typeof managedRuntimeUpdates.getManagedRuntimeUpdateCoordinator
        >);
      try {
        await expect(
          withManagedRuntimeManager({ getRuntimeStatus }, () =>
            resolveExpectedAcpCapabilitySourceVersion({ cliType: 'builtin', agentType: 'kimi' })
          )
        ).resolves.toBe('builtin-kimi:0.36.0');
      } finally {
        coordinatorSpy.mockRestore();
      }

      expect(enqueue).toHaveBeenCalledWith('kimi-code');
    });

    it('queues updates requested before coordinator start and still launches usable runtimes if scheduling throws', async () => {
      const ensured: string[] = [];
      const pruned: string[] = [];
      const coordinator = new managedRuntimeUpdates.ManagedRuntimeUpdateCoordinator(
        {
          listAvailableUpdates: async () => ['kimi-code'],
          getTargetVersion: () => '0.37.0',
          ensureCurrentRuntime: async (name) => {
            ensured.push(name);
            return {
              runtimeName: name,
              version: '0.37.0',
              platformArch: 'node',
              command: '/managed/kimi/package/dist/main.mjs',
            };
          },
          pruneSupersededVersions: async (name) => {
            pruned.push(name);
          },
          getDiagnostics: (name) => ({
            runtimeName: name,
            version: '0.37.0',
            platformArch: 'node',
            proxyEnvPresent: false,
            proxyConfiguredForRuntimeUrl: false,
          }),
        },
        { debug: () => {}, error: () => {} }
      );

      coordinator.enqueue('kimi-code');
      expect(ensured).toEqual([]);

      await coordinator.start();
      await coordinator.waitForIdle();
      expect(ensured).toEqual(['kimi-code']);
      expect(pruned).toEqual(['kimi-code']);

      await coordinator.shutdown();
      expect(() => coordinator.enqueue('claude-code')).not.toThrow();

      const coordinatorSpy = vi
        .spyOn(managedRuntimeUpdates, 'getManagedRuntimeUpdateCoordinator')
        .mockImplementation(() => {
          throw new Error('Managed runtime update coordinator is not configured');
        });
      const manager = vi.spyOn(managedRuntime, 'getManagedAgentRuntimeManager').mockReturnValue({
        resolveRuntimeForLaunch: async () => ({
          runtimeName: 'kimi-code',
          version: '0.36.0',
          targetVersion: '0.37.0',
          platformArch: 'node',
          command: '/managed/kimi/package/dist/main.mjs',
          updateAvailable: true,
        }),
      } as ReturnType<typeof managedRuntime.getManagedAgentRuntimeManager>);
      try {
        const launched = await resolveACPProcessLaunchAsync({
          cliType: 'builtin',
          agentType: 'kimi',
        });
        expect(launched.capabilitySourceVersion).toBe('builtin-kimi:0.36.0');
      } finally {
        manager.mockRestore();
        coordinatorSpy.mockRestore();
      }
    });
  });

  it('ignores legacy local Codex ACP env overrides in the sync resolver', () => {
    const previousPath = process.env.LODY_LOCAL_CODEX_ACP_PATH;
    const previousEnabled = process.env.LODY_LOCAL_CODEX_ACP;
    process.env.LODY_LOCAL_CODEX_ACP_PATH = '/tmp/local-acp-extension-codex';
    process.env.LODY_LOCAL_CODEX_ACP = '1';

    try {
      expect(() => resolveBuiltinACPSetting('codex')).toThrow(/resolveACPProcessLaunchAsync/);
    } finally {
      if (previousPath === undefined) {
        delete process.env.LODY_LOCAL_CODEX_ACP_PATH;
      } else {
        process.env.LODY_LOCAL_CODEX_ACP_PATH = previousPath;
      }
      if (previousEnabled === undefined) {
        delete process.env.LODY_LOCAL_CODEX_ACP;
      } else {
        process.env.LODY_LOCAL_CODEX_ACP = previousEnabled;
      }
    }
  });

  it('pins an exact version for every registry npx launch it serves from cache', () => {
    // --prefer-offline reuses whatever an unpinned spec first installed, forever.
    for (const agent of REGISTRY_ACP_AGENTS) {
      expect(agent.distribution.local?.command, agent.id).not.toBe('npx');
      if (!agent.distribution.npx) continue;
      const { args } = resolveACPSetting({ cliType: 'registry', agentType: agent.id }).exec;
      expect(parseNpxPackageSpecFromArgs(args)?.version, agent.id).toMatch(/^\d+\.\d+\.\d+/);
    }
  });

  it('refreshes metadata when a registry npx distribution is used', () => {
    const agent = getRegistryAgent('auggie');
    const npx = agent.distribution.npx;
    if (!npx) {
      throw new Error('Expected auggie to have an npx distribution');
    }

    const resolved = resolveACPSetting({ cliType: 'registry', agentType: 'auggie' });

    expect(resolved.exec).toMatchObject({
      command: 'npx',
      args: ['--prefer-offline', '-y', npx.package, ...(npx.args ?? [])],
    });
  });

  it('uses the direct ACP launch from the Factory Droid registry entry', () => {
    const agent = getRegistryAgent('factory-droid');
    const npx = agent.distribution.npx;
    if (!npx) {
      throw new Error('Expected Factory Droid to have an npx distribution');
    }

    expect(npx.package).toBe(`droid@${agent.version}`);
    expect(npx.args).toEqual(expect.arrayContaining(['exec', '--output-format', 'acp']));
    expect(npx.args).not.toContain('acp-daemon');
    expect(resolveACPSetting({ cliType: 'registry', agentType: 'factory-droid' })).toEqual({
      status: { agent: `Factory Droid@${agent.version}`, command: 'npx' },
      exec: {
        command: 'npx',
        args: ['--prefer-offline', '-y', npx.package, ...(npx.args ?? [])],
        env: npx.env,
      },
    });
    expect(getAcpCapabilitySourceVersion({ cliType: 'registry', agentType: 'factory-droid' })).toBe(
      `factory-droid@${agent.version}`
    );
  });

  it('keeps removed registry providers launchable without listing duplicates', () => {
    for (const id of ['devin', 'dimcode', 'kimi', 'kimi-code', 'minimax-code']) {
      expect(REGISTRY_ACP_AGENTS.some((agent) => agent.id === id)).toBe(false);
    }
    expect(() => resolveACPSetting({ cliType: 'registry', agentType: 'devin' })).toThrow(
      /resolveACPProcessLaunchAsync/
    );
    expect(resolveACPSetting({ cliType: 'registry', agentType: 'dimcode' }).exec.args).toEqual([
      '--prefer-offline',
      '-y',
      'dimcode@0.5.12',
      'acp',
    ]);
    expect(resolveACPSetting({ cliType: 'registry', agentType: 'minimax-code' }).exec.args).toEqual(
      ['--prefer-offline', '-y', '@minimax-ai/code-acp@0.7.9', 'acp']
    );
  });

  it('uses the hardcoded Interactive Claude registry provider with exact platform npx packages', () => {
    const agent = getRegistryAgent('claude-p');
    const npx = agent.distribution.npx;
    if (!npx) {
      throw new Error('Expected claude-p to have an npx distribution');
    }

    const resolved = resolveACPSetting({ cliType: 'registry', agentType: 'claude-p' });
    const expectedPackage = resolveRegistryNpxPackage(npx);

    expect(REGISTRY_ACP_AGENTS[0]?.id).toBe('claude-p');
    expect(resolved.exec).toEqual({
      command: 'npx',
      args: ['--registry=https://registry.npmjs.org/', '--prefer-offline', '-y', expectedPackage],
    });
    expect(getAcpCapabilitySourceVersion({ cliType: 'registry', agentType: 'claude-p' })).toBe(
      'claude-p@0.1.5'
    );
  });

  it('maps Interactive Claude registry npx packages by platform and falls back to wrapper', () => {
    const agent = getRegistryAgent('claude-p');
    const npx = agent.distribution.npx;
    if (!npx) {
      throw new Error('Expected claude-p to have an npx distribution');
    }

    expect(resolveRegistryNpxPackage(npx, 'darwin', 'arm64')).toBe(
      'acp-extension-claude-pty-darwin-arm64@0.1.5'
    );
    expect(resolveRegistryNpxPackage(npx, 'linux', 'x64')).toBe(
      'acp-extension-claude-pty-linux-x64@0.1.5'
    );
    expect(resolveRegistryNpxPackage(npx, 'win32', 'arm64')).toBe(
      'acp-extension-claude-pty-win32-arm64@0.1.5'
    );
    expect(resolveRegistryNpxPackage(npx, 'freebsd', 'x64')).toBe('acp-extension-claude-pty@0.1.5');
    expect(resolveRegistryNpxPackage(npx, 'linux', 'ia32')).toBe('acp-extension-claude-pty@0.1.5');
  });

  it('launches Kimi Code through the local kimi ACP command', () => {
    const resolved = resolveACPSetting({ cliType: 'registry', agentType: 'kimi-code' });

    expect(resolved).toEqual({
      status: { agent: 'Kimi Code CLI@local', command: 'kimi' },
      exec: {
        command: 'kimi',
        args: ['acp'],
      },
    });
  });

  it('refreshes metadata when a registry uvx distribution is used', () => {
    const resolved = resolveRegistryAgentACPSetting({
      id: 'fast-agent',
      name: 'Fast Agent',
      version: '1.2.3',
      distribution: {
        uvx: {
          package: 'fast-agent@1.2.3',
          args: ['--acp'],
          env: { FAST_AGENT_AUTO_UPDATE: '0' },
        },
      },
    });

    expect(resolved).toEqual({
      status: { agent: 'Fast Agent@1.2.3', command: 'uvx' },
      exec: {
        command: 'uvx',
        args: ['fast-agent@1.2.3', '--acp'],
        env: { FAST_AGENT_AUTO_UPDATE: '0' },
      },
    });
  });
});

describe('custom ACP resolution', () => {
  it('resolves a custom provider to its user-defined command and args', () => {
    const resolved = resolveACPSetting({
      cliType: 'custom',
      agentType: 'custom-1234',
      customAcp: { command: '/usr/local/bin/my-acp', args: ['--acp', '--flag=1'] },
    });

    expect(resolved).toEqual({
      status: { agent: 'custom:custom-1234', command: '/usr/local/bin/my-acp' },
      exec: { command: '/usr/local/bin/my-acp', args: ['--acp', '--flag=1'] },
    });
  });

  it('resolves a custom provider without args to an empty arg list', () => {
    const resolved = resolveACPSetting({
      cliType: 'custom',
      agentType: 'custom-1234',
      customAcp: { command: 'my-acp' },
    });

    expect(resolved.exec).toEqual({ command: 'my-acp', args: [] });
  });

  it('expands a leading ~ in the custom launch command', () => {
    const resolved = resolveACPSetting({
      cliType: 'custom',
      agentType: 'custom-1234',
      customAcp: { command: '~/bin/my-acp', args: ['--acp'] },
    });

    expect(resolved.exec).toEqual({ command: join(homedir(), 'bin/my-acp'), args: ['--acp'] });
    expect(resolved.status.command).toBe(join(homedir(), 'bin/my-acp'));
  });

  it('throws when a custom provider has no launch command', () => {
    expect(() => resolveACPSetting({ cliType: 'custom', agentType: 'custom-1234' })).toThrow(
      /no launch command/
    );
    expect(() =>
      resolveACPSetting({
        cliType: 'custom',
        agentType: 'custom-1234',
        customAcp: { command: '   ' },
      })
    ).toThrow(/no launch command/);
  });

  it('keys the capability source version on the launch spec so edits re-probe', () => {
    const v1 = getAcpCapabilitySourceVersion({
      cliType: 'custom',
      agentType: 'custom-1234',
      customAcp: { command: 'my-acp', args: ['--acp'] },
    });
    const v2 = getAcpCapabilitySourceVersion({
      cliType: 'custom',
      agentType: 'custom-1234',
      customAcp: { command: 'my-acp', args: ['--acp', '--new-flag'] },
    });

    expect(v1).not.toBe(v2);
    expect(
      getAcpCapabilitySourceVersion({
        cliType: 'custom',
        agentType: 'custom-1234',
        customAcp: { command: 'my-acp', args: ['--acp'] },
      })
    ).toBe(v1);
    expect(getAcpCapabilitySourceVersion({ cliType: 'custom', agentType: 'custom-1234' })).toBe(
      'custom:custom-1234:unknown'
    );
  });
});

describe('expandHomePath and normalizeAgentProcessEnv', () => {
  it('expands ~, $HOME, and ${HOME} prefixes in path values', () => {
    expect(expandHomePath('~/.claude-work', '/Users/test')).toBe(
      join('/Users/test', '.claude-work')
    );
    expect(expandHomePath('$HOME/.claude-work', '/Users/test')).toBe(
      join('/Users/test', '.claude-work')
    );
    expect(expandHomePath('${HOME}/.claude-work', '/Users/test')).toBe(
      join('/Users/test', '.claude-work')
    );
    expect(expandHomePath('~', '/Users/test')).toBe('/Users/test');
    expect(expandHomePath('/abs/path', '/Users/test')).toBe('/abs/path');
  });

  it('normalizes CLAUDE_CONFIG_DIR and strips empty CLAUDE_CONFIG_DIR values', () => {
    expect(
      normalizeAgentProcessEnv(
        {
          CLAUDE_CONFIG_DIR: ' ~/.claude-profile-a ',
          CODEX_HOME: '$HOME/.codex-work',
        },
        '/Users/test'
      )
    ).toEqual({
      CLAUDE_CONFIG_DIR: join('/Users/test', '.claude-profile-a'),
      CODEX_HOME: join('/Users/test', '.codex-work'),
    });

    expect(
      normalizeAgentProcessEnv(
        {
          CLAUDE_CONFIG_DIR: '   ',
          PATH: '/usr/bin',
        },
        '/Users/test'
      )
    ).toEqual({
      PATH: '/usr/bin',
    });
  });
});

describe('withDefaultAcpPathEntries', () => {
  it('prepends user-local bin directories to PATH', () => {
    const result = withDefaultAcpPathEntries({ PATH: '/usr/bin' });

    expect(result.PATH?.split(delimiter)).toEqual([
      join(homedir(), '.local/bin'),
      join(homedir(), 'bin'),
      join(homedir(), '.claude/local'),
      '/usr/bin',
    ]);
  });

  it('normalizes CLAUDE_CONFIG_DIR when preparing ACP PATH entries', () => {
    const result = withDefaultAcpPathEntries({
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '~/.claude-custom',
    });

    expect(result.CLAUDE_CONFIG_DIR).toBe(join(homedir(), '.claude-custom'));
  });

  it.each(['kimi', 'kimi-code'])('prepends the Kimi Code bin directory for %s', (agentType) => {
    const result = withDefaultAcpPathEntries({ PATH: '/usr/bin' }, agentType);

    expect(result.PATH?.split(delimiter)).toEqual([
      join(homedir(), '.kimi-code/bin'),
      join(homedir(), '.local/bin'),
      join(homedir(), 'bin'),
      join(homedir(), '.claude/local'),
      '/usr/bin',
    ]);
  });

  it('moves existing default entries to the front without duplicating them', () => {
    const localBin = join(homedir(), '.local/bin');
    const homeBin = join(homedir(), 'bin');
    const claudeLocal = join(homedir(), '.claude/local');
    const result = withDefaultAcpPathEntries({
      PATH: ['/usr/bin', `${localBin}/`, '/bin', homeBin, claudeLocal].join(delimiter),
    });

    expect(result.PATH?.split(delimiter)).toEqual([
      localBin,
      homeBin,
      claudeLocal,
      '/usr/bin',
      '/bin',
    ]);
  });
});

describe('mergeLoginShellEnv', () => {
  const splitPath = (value: string | undefined): string[] =>
    (value ?? '').split(delimiter).filter(Boolean);

  it('returns the base unchanged when the shell env is empty or missing', () => {
    const base = { PATH: '/usr/bin', HOME: '/home/u' };
    expect(mergeLoginShellEnv(base, null)).toEqual(base);
    expect(mergeLoginShellEnv(base, undefined)).toEqual(base);
    expect(mergeLoginShellEnv(base, {})).toEqual(base);
  });

  it('expands ~ and $HOME in CLAUDE_CONFIG_DIR even when login shell env is empty', () => {
    const base = { PATH: '/usr/bin', HOME: '/home/u', CLAUDE_CONFIG_DIR: '$HOME/.claude-work' };
    expect(mergeLoginShellEnv(base, null).CLAUDE_CONFIG_DIR).toBe('/home/u/.claude-work');
  });

  it('prepends login-shell PATH entries so user-installed tools resolve first', () => {
    // A GUI-launched daemon inherits a minimal PATH; the login shell knows where
    // tools like opencode actually live (homebrew, cargo, ~/.local/bin, ...).
    const base = { PATH: '/usr/bin:/bin' };
    const shell = { PATH: '/opt/homebrew/bin:/home/u/.local/bin:/usr/bin' };

    expect(splitPath(mergeLoginShellEnv(base, shell).PATH)).toEqual([
      '/opt/homebrew/bin',
      '/home/u/.local/bin',
      '/usr/bin',
      '/bin',
    ]);
  });

  it('keeps base-only PATH entries (e.g. runtime-injected node_modules/.bin)', () => {
    const base = { PATH: '/proj/node_modules/.bin:/usr/bin' };
    const shell = { PATH: '/home/u/.local/bin:/usr/bin' };

    expect(splitPath(mergeLoginShellEnv(base, shell).PATH)).toEqual([
      '/home/u/.local/bin',
      '/usr/bin',
      '/proj/node_modules/.bin',
    ]);
  });

  it('dedupes PATH entries that differ only by trailing slash', () => {
    const base = { PATH: '/usr/bin/' };
    const shell = { PATH: '/usr/bin' };

    expect(splitPath(mergeLoginShellEnv(base, shell).PATH)).toEqual(['/usr/bin']);
  });

  it('keeps the gh shim dir ahead of login-shell and default ACP entries', () => {
    // The session env prepends the shim, but the login shell and default ACP dirs are
    // merged in front of it afterwards. /usr/bin/gh would then win and run without
    // the shim's per-command credential selection.
    // Sessions use the shim dir of their own workspace broker, not the default one.
    const statePath = join(tmpdir(), 'broker-workspace-a.json');
    const shimDir = getGhShimHostBinDir(statePath);
    const base = { PATH: prependGhShimBinDirToPath('/proj/node_modules/.bin:/usr/bin', statePath) };
    const shell = { PATH: '/home/u/.local/bin:/usr/local/bin:/usr/bin:/bin' };

    const spawned = withDefaultAcpPathEntries(mergeLoginShellEnv(base, shell));

    expect(splitPath(spawned.PATH)).toEqual([
      shimDir,
      join(homedir(), '.local/bin'),
      join(homedir(), 'bin'),
      join(homedir(), '.claude/local'),
      '/home/u/.local/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/proj/node_modules/.bin',
    ]);
  });

  it("keeps the session's own shim first when the login shell carries another workspace's", () => {
    // A daemon started from inside a Lody agent inherits that agent's shim dir, and the
    // login-shell PATH is derived from the daemon's. Pinning the first shim dir found
    // would route this session's gh/git through the other workspace's broker.
    const ownShimDir = getGhShimHostBinDir(join(tmpdir(), 'broker-workspace-a.json'));
    const foreignShimDir = getGhShimHostBinDir(join(tmpdir(), 'broker-workspace-b.json'));
    const base = { PATH: [ownShimDir, foreignShimDir, '/usr/bin'].join(delimiter) };
    const shell = { PATH: [foreignShimDir, '/usr/local/bin', '/usr/bin'].join(delimiter) };

    const spawned = withDefaultAcpPathEntries(mergeLoginShellEnv(base, shell));

    expect(splitPath(spawned.PATH)[0]).toBe(ownShimDir);
  });

  it('does not promote a shim dir the base PATH did not lead with', () => {
    // Terminal PTYs merge onto the daemon env, which never deliberately leads with a shim.
    const foreignShimDir = getGhShimHostBinDir(join(tmpdir(), 'broker-workspace-b.json'));
    const base = { PATH: ['/usr/bin', foreignShimDir].join(delimiter) };
    const shell = { PATH: ['/usr/local/bin', foreignShimDir, '/usr/bin'].join(delimiter) };

    expect(splitPath(mergeLoginShellEnv(base, shell).PATH)).toEqual([
      '/usr/local/bin',
      foreignShimDir,
      '/usr/bin',
    ]);
  });

  it('lets base win for non-PATH vars but fills in vars only the shell has', () => {
    const base = { PATH: '/usr/bin', CODEX_HOME: '/work/.codex', LODY_E2E: '1' };
    const shell = { PATH: '/usr/bin', CODEX_HOME: '/home/u/.codex', LANG: 'en_US.UTF-8' };

    const merged = mergeLoginShellEnv(base, shell);

    // base-injected values are preserved...
    expect(merged.CODEX_HOME).toBe('/work/.codex');
    expect(merged.LODY_E2E).toBe('1');
    // ...while vars only the login shell defines are added.
    expect(merged.LANG).toBe('en_US.UTF-8');
  });
});

describe('managed Antigravity', () => {
  it('launches agy directly with HTTP MCP isolation and controlled updates', async () => {
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'antigravity',
        action: 'status',
      })
    ).resolves.toBeNull();
    await expect(
      resolveBuiltinAuthenticationProcessLaunch({
        cliType: 'builtin',
        agentType: 'antigravity',
        runtimeOverrides: { antigravityPath: '/test/agy' },
        action: 'login',
      })
    ).resolves.toEqual({
      command: '/test/agy',
      args: ['acp', '--login', '--disable-telemetry'],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    const manager = vi.spyOn(managedRuntime, 'getManagedAgentRuntimeManager').mockReturnValue({
      resolveRuntimeForLaunch: async () => ({
        runtimeName: 'antigravity',
        version: '1.5.9',
        targetVersion: '1.5.9',
        platformArch: 'darwin-arm64',
        command: '/managed/agy',
        updateAvailable: false,
      }),
    } as never);
    try {
      expect(
        await resolveACPProcessLaunchAsync({ cliType: 'builtin', agentType: 'antigravity' })
      ).toEqual({
        command: '/managed/agy',
        args: ['acp', '--disable-telemetry'],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        capabilitySourceVersion: 'builtin-antigravity:1.5.9',
      });
      const overridden = await resolveACPProcessLaunchAsync({
        cliType: 'builtin',
        agentType: 'antigravity',
        runtimeOverrides: { antigravityPath: '/user/agy' },
      });
      expect(overridden.command).toBe('/user/agy');
      expect(overridden.capabilitySourceVersion).toContain('+override:');
      // Skipping permissions keeps the managed runtime and its capability cache.
      expect(
        await resolveACPProcessLaunchAsync({
          cliType: 'builtin',
          agentType: 'antigravity',
          runtimeOverrides: { antigravitySkipPermissions: true },
        })
      ).toEqual({
        command: '/managed/agy',
        args: ['acp', '--disable-telemetry', '--dangerously-skip-permissions'],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        capabilitySourceVersion: 'builtin-antigravity:1.5.9',
      });
      expect(
        (
          await resolveACPProcessLaunchAsync({
            cliType: 'builtin',
            agentType: 'antigravity',
            runtimeOverrides: { antigravitySkipPermissions: false },
          })
        ).args
      ).toEqual(['acp', '--disable-telemetry']);
      expect(REGISTRY_ACP_AGENTS.some((a) => a.id === 'antigravity-acp')).toBe(false);
    } finally {
      manager.mockRestore();
    }
  });
});

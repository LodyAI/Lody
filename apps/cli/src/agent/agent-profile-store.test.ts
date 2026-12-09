import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD, type AgentConfigMeta } from '@lody/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  reconcileAgentProfileProcesses,
  registerAgentProfileProcess,
  waitForAgentProfileProcesses,
} from './agent-profile-process-usage';
import { agentProfileEnvironment, agentProfileSpawnEnvironment } from './agent-profile-runtime';
import { AgentProfileStore } from './agent-profile-store';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function baseConfig(
  agentType: 'claude' | 'grok' | 'minimax' | 'antigravity' | 'kimi',
  overrides: Partial<AgentConfigMeta> = {}
): AgentConfigMeta {
  return {
    id: randomUUID() as AgentConfigMeta['id'],
    machineId: 'machine-1' as AgentConfigMeta['machineId'],
    name: `${agentType} isolated`,
    cliType: 'builtin',
    agentType,
    env: {},
    accountProfile: {
      mode: 'oauth',
      profileId: randomUUID(),
    },
    ...overrides,
  };
}

describe('AgentProfileStore & runtime isolation', () => {
  it('enforces immutable profile bindings and rejects symlinks on profile storage', async () => {
    const root = await makeTempDir('lody-agent-profile-root-');
    const store = new AgentProfileStore(root, async () => {});
    const claudeConfig = baseConfig('claude', { profileSharedAssets: true });

    await expect(store.resolve('ws-1', claudeConfig)).rejects.toThrow('has not been authenticated');
    const pending = await store.resolve('ws-1', claudeConfig, true);
    if (!pending) throw new Error('Expected pending profile');
    expect(pending.home.endsWith(path.sep)).toBe(false);
    expect(pending.shareHostAssets).toBe(true);
    expect(await store.isReady(pending)).toBe(false);
    expect(
      await store.isAccountBound({
        workspaceId: 'ws-1',
        machineId: claudeConfig.machineId,
        configId: claudeConfig.id,
      })
    ).toBe(true);

    // Binding cannot be silently reassigned to another profileId or agentType.
    await expect(
      store.resolve(
        'ws-1',
        { ...claudeConfig, accountProfile: { mode: 'oauth', profileId: randomUUID() } },
        true
      )
    ).rejects.toThrow('bound to another account');
    await expect(
      store.resolve('ws-1', { ...claudeConfig, agentType: 'grok' }, true)
    ).rejects.toThrow('bound to another account');

    // Concurrent resolve race only allows one profile identity for a new configId.
    const freshId = randomUUID() as AgentConfigMeta['id'];
    const race = await Promise.allSettled(
      [0, 1].map(() => store.resolve('ws-1', baseConfig('grok', { id: freshId }), true))
    );
    expect(race.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);

    // Re-authentication on a ready profile stays allowed inside the same profile directory.
    await store.markReady(pending);
    expect(await store.isReady(pending)).toBe(true);
    const ready = await store.resolve('ws-1', claudeConfig);
    expect(ready?.home).toBe(pending.home);

    // Rejects symlinked storage root.
    const realTarget = await makeTempDir('lody-agent-profile-target-');
    const linkParent = await makeTempDir('lody-agent-profile-link-');
    const linkRoot = path.join(linkParent, 'linked-root');
    await symlink(realTarget, linkRoot);
    const symlinkStore = new AgentProfileStore(linkRoot, async () => {});
    await expect(symlinkStore.resolve('ws-1', baseConfig('claude'), true)).rejects.toThrow(
      'symbolic link'
    );
  });

  it('produces isolated environments for claude, grok, and minimax and rejects restricted agents', async () => {
    const root = await makeTempDir('lody-agent-env-root-');
    const hostHome = await makeTempDir('lody-host-home-');
    const store = new AgentProfileStore(root, async () => {});

    // 1. Claude: canonical CLAUDE_CONFIG_DIR + scrub inherited OAuth/routing + preserve CLAUDE_CODE_EXECUTABLE in spawn helper
    const claude = await store.resolve('ws-1', baseConfig('claude'), true);
    if (!claude) throw new Error('missing claude');
    await store.markReady(claude);
    const claudeEnv = agentProfileEnvironment(claude, {
      PATH: '/usr/bin',
      CLAUDE_CODE_OAUTH_TOKEN: 'leaked-oauth-token',
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'leaked-refresh',
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '9',
      CLAUDE_SECURESTORAGE_CONFIG_DIR: '/tmp/leaked-sec',
      ANTHROPIC_API_KEY: 'leaked-api-key',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CONFIG_DIR: '/Users/someone/.claude/',
      CLAUDE_CODE_EXECUTABLE: '/host/claude',
    });
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe(claude.home);
    expect(claudeEnv.CLAUDE_CONFIG_DIR?.endsWith('/')).toBe(false);
    expect(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(claudeEnv.CLAUDE_CODE_OAUTH_REFRESH_TOKEN).toBeUndefined();
    expect(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBeUndefined();
    expect(claudeEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
    expect(claudeEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(claudeEnv.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(claudeEnv.CLAUDE_CODE_EXECUTABLE).toBeUndefined();

    const claudeSpawn = await agentProfileSpawnEnvironment(
      { profile: claude },
      { PATH: '/usr/bin', CLAUDE_CODE_EXECUTABLE: '/managed/claude' },
      { hostHomeDir: hostHome, store }
    );
    expect(claudeSpawn.env.CLAUDE_CODE_EXECUTABLE).toBe('/managed/claude');
    expect(claudeSpawn.extraArgs).toEqual([]);

    // 2. Grok
    const grok = await store.resolve('ws-1', baseConfig('grok'), true);
    if (!grok) throw new Error('missing grok');
    const grokEnv = agentProfileEnvironment(grok, {
      PATH: '/usr/bin',
      XAI_API_KEY: 'leaked',
      GROK_CONFIG: '/tmp/other',
    });
    expect(grokEnv.GROK_HOME).toBe(grok.home);
    expect(grokEnv.XAI_API_KEY).toBeUndefined();
    expect(grokEnv.GROK_CONFIG).toBeUndefined();

    // 3. MiniMax Code: MINIMAX_DATA_DIR + scrub auth/profile vars + preserve host runtime locator (never NUL guard)
    const minimax = await store.resolve('ws-1', baseConfig('minimax'), true);
    if (!minimax) throw new Error('missing minimax');
    await store.markReady(minimax);
    const minimaxEnv = agentProfileEnvironment(minimax, {
      PATH: '/usr/bin',
      MINIMAX_PROFILE: 'work',
      MINIMAX_DATA_DIR: '/tmp/other-minimax',
      MCODE_PROVIDER_API_KEY: 'leaked-key',
      MINIMAX_API_KEY: 'leaked-api-key',
    });
    expect(minimaxEnv.MINIMAX_DATA_DIR).toBe(minimax.home);
    expect(minimaxEnv.MINIMAX_PROFILE).toBeUndefined();
    expect(minimaxEnv.MCODE_PROVIDER_API_KEY).toBeUndefined();
    expect(minimaxEnv.MINIMAX_API_KEY).toBeUndefined();

    const minimaxSpawn = await agentProfileSpawnEnvironment(
      { profile: minimax },
      {
        PATH: '/usr/bin',
        MINIMAX_CODE_PATH: '/host/mcode',
        MCODE_INSTALL_DIR: '/host/mcode-install',
        MINIMAX_PROFILE: 'leaked-profile',
      },
      { hostHomeDir: hostHome, store }
    );
    expect(minimaxSpawn.env.MINIMAX_DATA_DIR).toBe(minimax.home);
    expect(minimaxSpawn.env.MINIMAX_CODE_PATH).toBe('/host/mcode');
    expect(minimaxSpawn.env.MCODE_INSTALL_DIR).toBe('/host/mcode-install');
    expect(minimaxSpawn.env.MINIMAX_PROFILE).toBeUndefined();
    expect(minimaxSpawn.extraArgs).toEqual([]);

    const minimaxGuardedSpawn = await agentProfileSpawnEnvironment(
      { profile: minimax },
      {
        PATH: '/usr/bin',
        MINIMAX_CODE_PATH: AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
      },
      { hostHomeDir: hostHome, store }
    );
    expect(minimaxGuardedSpawn.env.MINIMAX_CODE_PATH).toBeUndefined();

    await expect(store.resolve('ws-1', baseConfig('antigravity'), true)).rejects.toThrow(
      'managed agent runtime'
    );
    await expect(store.resolve('ws-1', baseConfig('kimi'), true)).rejects.toThrow(
      'managed agent runtime'
    );
  });

  it('tracks active processes, defers deletion until processes exit, runs Claude logout, and clears profile homes', async () => {
    const root = await makeTempDir('lody-agent-remove-root-');
    let claudeLogoutCalls = 0;
    const store = new AgentProfileStore(root, async (profile, lease) => {
      claudeLogoutCalls += 1;
      expect(profile.agentType).toBe('claude');
      expect(lease.token).toBeTruthy();
    });

    const cfg = baseConfig('claude');
    const profile = await store.resolve('ws-1', cfg, true);
    if (!profile) throw new Error('missing profile');
    await store.markReady(profile);
    await writeFile(path.join(profile.home, 'secret-session.json'), '{}');

    // Exited child process record is reclaimed cleanly.
    const exitedUse = await registerAgentProfileProcess(profile);
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    exitedUse.recordNativePid(child.pid);
    await once(child, 'exit');
    expect(await reconcileAgentProfileProcesses(profile.profileDir)).toBe(true);

    // Live process blocks deletion while active.
    const liveUse = await registerAgentProfileProcess(profile);
    liveUse.recordNativePid(process.pid);
    expect(await store.remove(profile)).toBe(false);
    expect(claudeLogoutCalls).toBe(0);
    await expect(store.resolve('ws-1', cfg)).rejects.toThrow('was removed');
    await expect(store.markReady(profile)).rejects.toThrow('was removed');

    await liveUse();
    expect(await waitForAgentProfileProcesses(profile.profileDir, 0)).toBe(true);
    expect(await store.remove(profile)).toBe(true);
    expect(claudeLogoutCalls).toBe(1);
    await expect(lstat(profile.home)).rejects.toThrow();

    // Idempotent subsequent removal does not invoke logout again.
    expect(await store.remove(profile)).toBe(true);
    expect(claudeLogoutCalls).toBe(1);
    const persisted = JSON.parse(
      await readFile(path.join(profile.profileDir, 'profile.json'), 'utf8')
    );
    expect(persisted).toMatchObject({ state: 'removed', credentialsRemoved: true });
  });
});

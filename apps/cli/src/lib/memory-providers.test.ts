import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { LODY_MEMORY_PROVIDER_ID, type MemoryProviderRequest } from '@lody/shared';
import {
  applyMemoryEnvironment,
  createLodyMemoryProvider,
  createNowledgeMemoryProvider,
  handleMemoryProviderRequest,
  handleRelayedMemoryProviderRequest,
  memoryEnvironment,
  type MemoryCommandRunner,
  type MemoryProvider,
  type MemoryProviderHost,
} from './memory-providers';
import { createEverMeMemoryProvider } from './everme-provider';
import { createPowerContextMemoryProvider } from './powercontext-provider';

describe('Nowledge memory provider', () => {
  it.each(['ok', 'healthy'])(
    'enrolls a literal identity with %s status and returns the updated provider catalog',
    async (status) => {
      const profiles: {
        id: string;
        displayName: string;
        sourceApp: string;
        defaultSpaceId: string;
      }[] = [];
      const provider = createNowledgeMemoryProvider(async (args) => {
        if (args[0] === 'status') return { stdout: JSON.stringify({ status }) };
        if (args[1] === 'enroll') {
          // Model the CLI argv boundary: metacharacters must remain one literal value.
          const name = args[args.indexOf('--name') + 1];
          profiles.push({
            id: args[2] ?? '',
            displayName: name ?? '',
            sourceApp: args[args.indexOf('--source-app') + 1] ?? '',
            defaultSpaceId: args.includes('--default-space')
              ? (args[args.indexOf('--default-space') + 1] ?? '')
              : '',
          });
          return { stdout: '{}' };
        }
        return { stdout: JSON.stringify({ agentProfiles: profiles }) };
      });
      const result = await handleMemoryProviderRequest(
        {
          action: 'create',
          providerId: provider.id,
          input: { id: 'reviewer', name: 'Review $(literal); name' },
        },
        [provider]
      );
      expect(result).toEqual({
        type: 'machine/memory',
        status: 'ready',
        memories: [
          {
            id: 'reviewer',
            name: 'Review $(literal); name',
            description: undefined,
          },
        ],
      });
      expect(profiles[0]).toMatchObject({ sourceApp: 'lody.ai', defaultSpaceId: '' });
      expect(memoryEnvironment({ providerId: provider.id, memoryId: 'reviewer' })).toEqual({
        NMEM_AGENT_ID: 'reviewer',
      });
    }
  );
  it.each(['ok', 'healthy'])(
    'does not mutate identities after a failed %s probe',
    async (status) => {
      const profiles: string[] = [];
      const provider = createNowledgeMemoryProvider(async (args) => {
        if (args[0] === 'status') return { stdout: JSON.stringify({ status }), code: 1 };
        profiles.push(args[2] ?? 'unexpected inventory');
        return { stdout: '{}' };
      });
      for (const action of ['create', 'update'] as const) {
        expect(
          await handleMemoryProviderRequest(
            { action, providerId: provider.id, input: { id: 'reviewer', name: 'Reviewer' } },
            [provider]
          )
        ).toEqual({ type: 'machine/memory', status: 'not_running', memories: [] });
      }
      expect(profiles).toEqual([]);
    }
  );
  it('does not present failed or malformed catalogs as an empty success', async () => {
    const provider = createNowledgeMemoryProvider(async (args) =>
      args[0] === 'status'
        ? { stdout: '{"status":"ok"}' }
        : { stdout: '{"agentProfiles":[{"name":"missing id"}]}' }
    );
    expect(
      (await handleMemoryProviderRequest({ action: 'list', providerId: provider.id }, [provider]))
        .status
    ).toBe('error');
    expect(() => memoryEnvironment({ providerId: 'missing', memoryId: 'reviewer' })).toThrow(
      'Unsupported memory provider'
    );
    const inherited = { PATH: '/usr/bin', NMEM_AGENT_ID: 'stale-agent' };
    expect(applyMemoryEnvironment(inherited, undefined)).toEqual({ PATH: '/usr/bin' });
    expect(inherited.NMEM_AGENT_ID).toBe('stale-agent');
    expect(
      applyMemoryEnvironment(inherited, { providerId: provider.id, memoryId: 'fresh' })
    ).toEqual({ PATH: '/usr/bin', NMEM_AGENT_ID: 'fresh' });
  });
});

/** Lets the job an install leaves running reach its next await. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const signedIn = { stdout: JSON.stringify({ ok: true, data: { accountId: 'test-account' } }) };
const signedOut = { stdout: JSON.stringify({ ok: false, data: null }), code: 1 };
const noPlatforms = { stdout: JSON.stringify({ ok: true, data: { platforms: [] } }) };

describe('EverMe agent connection job', () => {
  /** A signed-in machine whose Codex row follows the commands EverCLI ran. */
  const connectHarness = (connected: boolean, before?: (args: string[]) => Promise<void>) => {
    const state = { connected, mutations: [] as string[][] };
    const provider = createEverMeMemoryProvider(async (args) => {
      await before?.(args);
      if (args[0] === 'auth') return signedIn;
      if (args[1] === 'install' || args[1] === 'uninstall') {
        state.mutations.push(args);
        state.connected = args[1] === 'install';
        return { stdout: '{}' };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          data: {
            platforms: [{ platform: 'codex', installed: true, hasEverMeEntry: state.connected }],
          },
        }),
      };
    });
    return { provider, state };
  };
  const ask = (provider: MemoryProvider, request: MemoryProviderRequest) =>
    handleMemoryProviderRequest(request, [provider]);
  const finished = async (provider: MemoryProvider) => {
    for (let tick = 0; tick < 20; tick++) {
      const reply = await ask(provider, { action: 'connectPoll', providerId: 'everme' });
      if (reply.agentsJob?.status !== 'running') return reply;
      await settle();
    }
    throw new Error('the connect job never finished');
  };

  it.each(['connect', 'disconnect'] as const)(
    'answers %s before EverCLI finishes and reports the inventory the job left',
    async (action) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { provider, state } = connectHarness(action === 'disconnect', async (args) => {
        if (args[1] === 'install' || args[1] === 'uninstall') await held;
      });
      const reply = await ask(provider, { action, providerId: 'everme', targets: ['codex'] });
      expect(reply).toMatchObject({ status: 'ready', agentsJob: { status: 'running' } });
      await settle();
      expect(
        (await ask(provider, { action: 'connectPoll', providerId: 'everme' })).agentsJob
      ).toEqual({ status: 'running' });
      release();
      const done = await finished(provider);
      expect(done.agentsJob).toEqual({ status: 'done' });
      expect(done.agents?.find((agent) => agent.id === 'codex')).toMatchObject({
        connected: action === 'connect',
      });
      expect(state.connected).toBe(action === 'connect');
    }
  );

  it('still connects when every EverCLI call takes most of its budget', async () => {
    // Probe and inventory at 19s each used to leave no room for the command
    // inside one request, so every retry was deferred before it started.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    try {
      const { provider, state } = connectHarness(false, async () => {
        vi.setSystemTime(Date.now() + 19_000);
      });
      await ask(provider, { action: 'connect', providerId: 'everme', targets: ['codex'] });
      const done = await finished(provider);
      expect(state.mutations).toHaveLength(1);
      expect(done.agents?.find((agent) => agent.id === 'codex')).toMatchObject({
        connected: true,
      });
      expect(done.agents?.find((agent) => agent.id === 'codex')?.notice).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejoins a running batch instead of starting a second one', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { provider, state } = connectHarness(false, async (args) => {
      if (args[1] === 'install') await held;
    });
    await ask(provider, { action: 'connect', providerId: 'everme', targets: ['codex'] });
    await settle();
    const second = await ask(provider, {
      action: 'connect',
      providerId: 'everme',
      targets: ['codex'],
    });
    expect(second.agentsJob).toEqual({ status: 'running' });
    release();
    await finished(provider);
    expect(state.mutations).toHaveLength(1);
  });

  it('reports a failed job, and no job at all, as an error to refresh from', async () => {
    const fresh = connectHarness(false).provider;
    expect(await ask(fresh, { action: 'connectPoll', providerId: 'everme' })).toMatchObject({
      status: 'error',
      agentsJob: { status: 'failed' },
    });
    const broken = createEverMeMemoryProvider(async (args) =>
      args[0] === 'auth' ? signedIn : { stdout: 'not json' }
    );
    await ask(broken, { action: 'connect', providerId: 'everme', targets: ['codex'] });
    expect(await finished(broken)).toMatchObject({
      status: 'error',
      agentsJob: { status: 'failed' },
    });
  });
});

describe('EverMe is set up only on the machine itself', () => {
  const requests: MemoryProviderRequest[] = [
    { action: 'list', providerId: 'everme' },
    { action: 'signIn', providerId: 'everme' },
    { action: 'signInPoll', providerId: 'everme' },
    { action: 'install', providerId: 'everme' },
    { action: 'installPoll', providerId: 'everme' },
    { action: 'uninstall', providerId: 'everme' },
    { action: 'uninstallPoll', providerId: 'everme' },
    { action: 'connectPoll', providerId: 'everme' },
    { action: 'connect', providerId: 'everme', targets: ['codex'] },
    { action: 'disconnect', providerId: 'everme', targets: ['codex'] },
  ];
  it.each(requests)('refuses a relayed $action without running EverCLI or npm', async (request) => {
    const ran: string[][] = [];
    const record: MemoryCommandRunner = async (args) => {
      ran.push(args);
      return signedIn;
    };
    const provider = createEverMeMemoryProvider(record, record, async () => {
      ran.push(['provision-node']);
    });
    const result = await handleRelayedMemoryProviderRequest(request, [provider]);
    expect(result.status).toBe('error');
    expect(result.signIn).toBeUndefined();
    expect(result.install).toBeUndefined();
    expect(result.uninstall).toBeUndefined();
    expect(result.agents).toBeUndefined();
    expect(result.account).toBeUndefined();
    expect(ran).toEqual([]);
  });
  it('still serves an identity provider over the relay', async () => {
    const provider = createNowledgeMemoryProvider(async (args) =>
      args[0] === 'status'
        ? { stdout: JSON.stringify({ status: 'ok' }) }
        : { stdout: JSON.stringify({ agentProfiles: [{ id: 'reviewer', displayName: 'Review' }] }) }
    );
    const result = await handleRelayedMemoryProviderRequest(
      { action: 'list', providerId: provider.id },
      [provider]
    );
    expect(result.status).toBe('ready');
    expect(result.memories.map((memory) => memory.id)).toEqual(['reviewer']);
  });
});

describe('EverMe browser sign-in', () => {
  const pending = {
    stdout: JSON.stringify({
      ok: true,
      data: {
        status: 'pending',
        deviceCode: 'device-secret',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://everme.test/device?code=ABCD-1234',
        expiresInSec: 600,
      },
    }),
  };
  /** A machine with EverCLI and nobody signed in, until `approve` is called. */
  const signInHarness = (poll: () => { stdout: string; code?: string | number }) => {
    let approved = false;
    const polled: string[] = [];
    const provider = createEverMeMemoryProvider(async (args) => {
      if (args[0] === 'auth' && args[1] === 'status') return approved ? signedIn : signedOut;
      if (args[0] === 'auth' && args.includes('--no-wait')) return pending;
      if (args[0] === 'auth' && args.includes('--device-code')) {
        polled.push(args[args.indexOf('--device-code') + 1] ?? '');
        return poll();
      }
      return noPlatforms;
    });
    return {
      provider,
      polled,
      approve: () => {
        approved = true;
      },
    };
  };

  it('shows the page and the user code but keeps the device code on the machine', async () => {
    const { provider, polled } = signInHarness(() => ({
      stdout: JSON.stringify({ ok: true, data: { status: 'pending' } }),
    }));
    const started = await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [
      provider,
    ]);
    expect(started.signIn).toEqual({
      status: 'pending',
      verificationUrl: 'https://everme.test/device?code=ABCD-1234',
      userCode: 'ABCD-1234',
      expiresInSec: 600,
    });
    expect(JSON.stringify(started)).not.toContain('device-secret');
    const polledOnce = await handleMemoryProviderRequest(
      { action: 'signInPoll', providerId: 'everme' },
      [provider]
    );
    expect(polledOnce.signIn).toEqual({ status: 'pending' });
    expect(polled).toEqual(['device-secret']);
  });

  it('keeps a flow pending through a failed poll and a failed status probe', async () => {
    const { provider } = signInHarness(() => ({ stdout: '', code: 'ECONNREFUSED' }));
    await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [provider]);
    const result = await handleMemoryProviderRequest(
      { action: 'signInPoll', providerId: 'everme' },
      [provider]
    );
    expect(result.signIn).toEqual({ status: 'pending' });
    expect(result.status).toBe('not_running');
  });

  it('ends the flow only when EverCLI calls the code spent', async () => {
    const { provider, polled } = signInHarness(() => ({
      stdout: JSON.stringify({ ok: false, error: { type: 'auth' } }),
      code: 1,
    }));
    await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [provider]);
    const spent = await handleMemoryProviderRequest(
      { action: 'signInPoll', providerId: 'everme' },
      [provider]
    );
    expect(spent.signIn).toEqual({ status: 'expired' });
    const after = await handleMemoryProviderRequest(
      { action: 'signInPoll', providerId: 'everme' },
      [provider]
    );
    expect(after.signIn).toEqual({ status: 'expired' });
    expect(polled).toEqual(['device-secret']);
  });

  it('reports the signed-in machine and its agents once the browser approves', async () => {
    const harness = signInHarness(() => {
      harness.approve();
      return { stdout: JSON.stringify({ ok: true, data: { status: 'approved' } }) };
    });
    await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [
      harness.provider,
    ]);
    const result = await handleMemoryProviderRequest(
      { action: 'signInPoll', providerId: 'everme' },
      [harness.provider]
    );
    expect(result.signIn).toEqual({ status: 'approved' });
    expect(result.status).toBe('ready');
    expect(result.agents?.length).toBeGreaterThan(0);
    // The first connection right after signing in names the account it uploads to.
    expect(result.account).toBe('test-account');
  });

  it('stops polling once the code has outlived its own deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const { provider, polled } = signInHarness(() => ({
        stdout: JSON.stringify({ ok: true, data: { status: 'pending' } }),
      }));
      await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [provider]);
      vi.setSystemTime(600_001);
      const result = await handleMemoryProviderRequest(
        { action: 'signInPoll', providerId: 'everme' },
        [provider]
      );
      expect(result.signIn).toEqual({ status: 'expired' });
      expect(polled).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an approval page a browser would not open as a web page', async () => {
    const provider = createEverMeMemoryProvider(async (args) => {
      if (args[1] === 'status') return signedOut;
      return {
        stdout: JSON.stringify({
          ok: true,
          data: { status: 'pending', deviceCode: 'device-secret', verificationUrl: 'file:///x' },
        }),
      };
    });
    const result = await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [
      provider,
    ]);
    expect(result.status).toBe('error');
    expect(result.signIn).toBeUndefined();
  });

  it('starts no second flow on a machine that is already signed in', async () => {
    const ran: string[][] = [];
    const provider = createEverMeMemoryProvider(async (args) => {
      ran.push(args);
      return args[0] === 'auth' ? signedIn : noPlatforms;
    });
    const result = await handleMemoryProviderRequest({ action: 'signIn', providerId: 'everme' }, [
      provider,
    ]);
    expect(result.signIn).toEqual({ status: 'approved' });
    expect(ran.some((args) => args.includes('login'))).toBe(false);
  });
});

describe('EverMe install', () => {
  /** EverCLI is absent until an npm run that succeeds puts it on the machine. */
  const installHarness = (
    npm: (attempt: number) => { stdout: string; stderr?: string; code?: string | number },
    provision: () => Promise<void> = async () => {}
  ) => {
    let present = false;
    let attempts = 0;
    let provisioned = 0;
    const provider = createEverMeMemoryProvider(
      async (args) => {
        if (args[0] === 'auth') return present ? signedOut : { stdout: '', code: 'ENOENT' };
        return noPlatforms;
      },
      async () => {
        const result = npm(++attempts);
        if (result.code === undefined) present = true;
        return result;
      },
      async () => {
        provisioned++;
        await provision();
      }
    );
    return { provider, attempts: () => attempts, provisioned: () => provisioned };
  };
  const request = (provider: ReturnType<typeof createEverMeMemoryProvider>, action: string) =>
    handleMemoryProviderRequest({ action, providerId: 'everme' } as MemoryProviderRequest, [
      provider,
    ]);

  it('installs with the machine’s own npm and lands signed out', async () => {
    const harness = installHarness(() => ({ stdout: '' }));
    expect((await request(harness.provider, 'install')).install).toEqual({
      status: 'running',
      step: 'provider',
    });
    await settle();
    const landed = await request(harness.provider, 'installPoll');
    expect(landed.install).toEqual({ status: 'done' });
    expect(landed.status).toBe('not_running');
    expect(harness.attempts()).toBe(1);
    expect(harness.provisioned()).toBe(0);
  });

  it.each([
    ['no npm', { stdout: '', code: 'ENOENT' }],
    ['an unwritable global folder', { stdout: '', stderr: 'npm error code EACCES', code: 243 }],
  ])('brings its own Node.js when the machine has %s, then installs', async (_name, failed) => {
    const harness = installHarness((attempt) => (attempt === 1 ? failed : { stdout: '' }));
    await request(harness.provider, 'install');
    await settle();
    expect((await request(harness.provider, 'installPoll')).install).toEqual({ status: 'done' });
    expect(harness.provisioned()).toBe(1);
    expect(harness.attempts()).toBe(2);
  });

  it('names the cause when neither npm nor its own Node.js can install', async () => {
    const harness = installHarness(
      () => ({ stdout: '', stderr: 'npm error code EACCES', code: 243 }),
      async () => {
        throw new Error('offline');
      }
    );
    await request(harness.provider, 'install');
    await settle();
    const result = await request(harness.provider, 'installPoll');
    expect(result.install).toEqual({ status: 'failed', failure: 'permission' });
    expect(result.status).toBe('not_installed');
    expect(harness.attempts()).toBe(1);
  });

  it('does not bring its own Node.js for a failure it cannot explain', async () => {
    const harness = installHarness(() => ({ stdout: '', stderr: 'npm error network', code: 1 }));
    await request(harness.provider, 'install');
    await settle();
    expect((await request(harness.provider, 'installPoll')).install).toEqual({ status: 'failed' });
    expect(harness.provisioned()).toBe(0);
  });

  it('joins a running install instead of starting a second one', async () => {
    let finish: (() => void) | undefined;
    let attempts = 0;
    const provider = createEverMeMemoryProvider(
      async () => ({ stdout: '', code: 'ENOENT' }),
      () =>
        new Promise((resolve) => {
          attempts++;
          finish = () => resolve({ stdout: '' });
        })
    );
    await request(provider, 'install');
    expect((await request(provider, 'install')).install).toEqual({
      status: 'running',
      step: 'provider',
    });
    expect((await request(provider, 'installPoll')).install?.status).toBe('running');
    expect(attempts).toBe(1);
    finish?.();
    await settle();
  });

  it('leaves an EverCLI that already answers alone', async () => {
    let attempts = 0;
    const provider = createEverMeMemoryProvider(
      async (args) => (args[0] === 'auth' ? signedIn : noPlatforms),
      async () => {
        attempts++;
        return { stdout: '' };
      }
    );
    const result = await request(provider, 'install');
    expect(result.install).toEqual({ status: 'done' });
    expect(result.status).toBe('ready');
    expect(attempts).toBe(0);
  });
});

describe('EverMe uninstall', () => {
  /** EverCLI answers until an npm uninstall that succeeds takes it away. */
  const uninstallHarness = (
    npm: (args: string[]) => Promise<{ stdout: string; stderr?: string; code?: string | number }>
  ) => {
    let present = true;
    const ran: string[][] = [];
    const provider = createEverMeMemoryProvider(
      async (args) => {
        if (args[0] === 'auth') return present ? signedIn : { stdout: '', code: 'ENOENT' };
        return noPlatforms;
      },
      async (args) => {
        ran.push(args);
        const result = await npm(args);
        if (result.code === undefined) present = args[0] === 'install';
        return result;
      }
    );
    return { provider, ran };
  };
  const request = (provider: MemoryProvider, action: string) =>
    handleMemoryProviderRequest({ action, providerId: 'everme' } as MemoryProviderRequest, [
      provider,
    ]);

  it('removes only the global @everme/cli package and lands back on not installed', async () => {
    const harness = uninstallHarness(async () => ({ stdout: '' }));
    const started = await request(harness.provider, 'uninstall');
    expect(started.uninstall).toEqual({ status: 'running' });
    await settle();
    const done = await request(harness.provider, 'uninstallPoll');
    expect(done.uninstall).toEqual({ status: 'done' });
    expect(done.status).toBe('not_installed');
    expect(done.account).toBeUndefined();
    expect(harness.ran).toEqual([['uninstall', '--global', '@everme/cli']]);
    // The install entry works again on the same provider.
    await request(harness.provider, 'install');
    await settle();
    expect((await request(harness.provider, 'installPoll')).install).toEqual({ status: 'done' });
    expect((await request(harness.provider, 'list')).status).toBe('ready');
  });

  it('keeps EverMe installed and retryable when npm cannot remove it', async () => {
    let attempt = 0;
    const harness = uninstallHarness(async () =>
      ++attempt === 1 ? { stdout: '', stderr: 'npm error code EACCES', code: 243 } : { stdout: '' }
    );
    await request(harness.provider, 'uninstall');
    await settle();
    const failed = await request(harness.provider, 'uninstallPoll');
    expect(failed.uninstall).toEqual({ status: 'failed', failure: 'permission' });
    expect(failed.status).toBe('ready');
    await request(harness.provider, 'uninstall');
    await settle();
    expect((await request(harness.provider, 'uninstallPoll')).uninstall).toEqual({
      status: 'done',
    });
  });

  it('reports a failure when npm succeeds but EverCLI still answers', async () => {
    const provider = createEverMeMemoryProvider(
      async (args) => (args[0] === 'auth' ? signedIn : noPlatforms),
      async () => ({ stdout: 'up to date' })
    );
    await request(provider, 'uninstall');
    await settle();
    expect((await request(provider, 'uninstallPoll')).uninstall).toEqual({ status: 'failed' });
  });

  it('runs one npm job at a time across install, uninstall and connect', async () => {
    let finish: (() => void) | undefined;
    const harness = uninstallHarness(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ stdout: '' });
        })
    );
    await request(harness.provider, 'uninstall');
    expect((await request(harness.provider, 'uninstall')).uninstall).toEqual({ status: 'running' });
    const install = await request(harness.provider, 'install');
    expect(install.status).toBe('error');
    expect(install.install).toBeUndefined();
    const connect = await handleMemoryProviderRequest(
      { action: 'connect', providerId: 'everme', targets: ['codex'] },
      [harness.provider]
    );
    expect(connect.status).toBe('error');
    expect(connect.agentsJob).toBeUndefined();
    expect(harness.ran).toEqual([['uninstall', '--global', '@everme/cli']]);
    finish?.();
    await settle();
    expect((await request(harness.provider, 'uninstallPoll')).uninstall?.status).toBe('done');
  });

  it('refuses to uninstall while an install is still running', async () => {
    let finish: (() => void) | undefined;
    const provider = createEverMeMemoryProvider(
      async () => ({ stdout: '', code: 'ENOENT' }),
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ stdout: '' });
        })
    );
    await request(provider, 'install');
    const refused = await request(provider, 'uninstall');
    expect(refused.status).toBe('error');
    expect(refused.uninstall).toBeUndefined();
    finish?.();
    await settle();
  });
});

describe('PowerContext agent connections', () => {
  const hosts = ['claude-code', 'codex', 'kimi-code', 'opencode', 'pi'];
  const command = (host: string) => host.replace('-', '_');
  /**
   * A machine as `powercontext doctor --json` reports it: only check names and
   * statuses carry meaning, and doctor exits 1 whenever any check failed.
   */
  const harness = (
    options: {
      absent?: string[];
      /** Hosts whose Server check passes; all of them by default. */
      serverUp?: string[];
      /** Saved Kimi configuration; doctor reports `configuration` only while none is saved. */
      saved?: string[];
      /** Hosts with one more check that fails, as Kimi's Scope check can. */
      failing?: string[];
      /** 1-based doctor runs that print nothing, exiting with this code. */
      silent?: Record<number, 'failed' | 'ENOENT'>;
      setup?: (args: string[]) => Awaited<ReturnType<MemoryCommandRunner>> | undefined;
    } = {}
  ) => {
    const registered = new Set<string>(['claude-code']);
    const setups: string[][] = [];
    const doctored: string[][] = [];
    const run: MemoryCommandRunner = async (args) => {
      const selected = args.slice(1, -1);
      doctored.push(selected);
      const silent = options.silent?.[doctored.length];
      if (silent) return { stdout: '', code: silent };
      const status = (ok: boolean) => ({ ok, status: ok ? 'ok' : 'failed', detail: 'synthetic' });
      const report = Object.fromEntries(
        selected.map((host) => {
          const present = !options.absent?.includes(host);
          const checks = {
            [command(host)]: status(present),
            [host === 'pi' ? 'package' : 'plugin']: status(present && registered.has(host)),
            [host === 'kimi-code' ? 'server' : 'server_liveness']: status(
              options.serverUp?.includes(host) ?? true
            ),
            ...(host === 'kimi-code' && !registered.has(host) && !options.saved?.includes(host)
              ? { configuration: status(false) }
              : {}),
            scope: status(!options.failing?.includes(host)),
          };
          const ok = Object.values(checks).every((check) => check.ok);
          return [host, { ok, status: ok ? 'ok' : 'failed', checks }];
        })
      );
      return { stdout: JSON.stringify({ ok: false, hosts: report }), code: 1 };
    };
    const runSetup: MemoryCommandRunner = async (args) => {
      setups.push(args);
      const result = options.setup?.(args);
      if (result) return result;
      if (args.includes('--remove')) registered.delete(args[1] ?? '');
      else registered.add(args[1] ?? '');
      return { stdout: '{"ok":true}' };
    };
    const provider = createPowerContextMemoryProvider(run, runSetup);
    return { provider, setups, doctored, registered };
  };
  const ask = (provider: MemoryProvider, request: MemoryProviderRequest) =>
    handleMemoryProviderRequest(request, [provider]);
  const finished = async (provider: MemoryProvider) => {
    for (let tick = 0; tick < 20; tick++) {
      const reply = await ask(provider, { action: 'connectPoll', providerId: 'powercontext' });
      if (reply.agentsJob?.status !== 'running') return reply;
      await settle();
    }
    throw new Error('the connect job never finished');
  };

  it('reads each agent from doctor’s check names and statuses', async () => {
    const { provider } = harness({ absent: ['pi'] });
    const reply = await ask(provider, { action: 'list', providerId: 'powercontext' });
    expect(reply.status).toBe('ready');
    expect(
      reply.agents?.map(({ id, integration, connectable, connected, notice }) => ({
        id,
        integration,
        connectable,
        connected,
        notice,
      }))
    ).toEqual([
      { id: 'claude', integration: 'hook', connectable: true, connected: true, notice: undefined },
      { id: 'codex', integration: 'mcp', connectable: true, connected: false, notice: undefined },
      { id: 'kimi', integration: 'hook', connectable: true, connected: false, notice: undefined },
      {
        id: 'opencode',
        integration: 'hook',
        connectable: true,
        connected: false,
        notice: undefined,
      },
      {
        id: 'pi',
        integration: 'hook',
        connectable: false,
        connected: false,
        notice: 'absent_on_machine',
      },
    ]);
    expect(reply.agents?.find((agent) => agent.id === 'claude')?.aliases).toEqual(['claude-p']);
  });

  it('tells a missing CLI apart from a Server nobody can reach', async () => {
    const missing = createPowerContextMemoryProvider(async () => ({ stdout: '', code: 'ENOENT' }));
    expect((await ask(missing, { action: 'list', providerId: 'powercontext' })).status).toBe(
      'not_installed'
    );
    const reachedByPi = harness({ serverUp: ['pi'] });
    expect(
      (await ask(reachedByPi.provider, { action: 'list', providerId: 'powercontext' })).status
    ).toBe('ready');
    const stopped = harness({ serverUp: [] });
    const reply = await ask(stopped.provider, {
      action: 'connect',
      providerId: 'powercontext',
      targets: ['codex'],
    });
    expect(reply).toEqual({ type: 'machine/memory', status: 'not_running', memories: [] });
    expect(stopped.setups).toEqual([]);
    const garbled = createPowerContextMemoryProvider(async () => ({ stdout: 'Usage:', code: 2 }));
    expect((await ask(garbled, { action: 'list', providerId: 'powercontext' })).status).toBe(
      'error'
    );
  });

  it('connects through setup, re-reading only the hosts it touched', async () => {
    const { provider, setups, doctored } = harness();
    await ask(provider, {
      action: 'connect',
      providerId: 'powercontext',
      targets: ['claude-p', 'kimi', 'kimi-code', 'opencode'],
    });
    const done = await finished(provider);
    expect(setups).toEqual([
      ['setup', 'kimi-code', '--json', '--workspace-scope'],
      ['setup', 'opencode', '--json'],
    ]);
    expect(doctored.at(-1)).toEqual(['kimi-code', 'opencode']);
    expect(done.agentsJob).toEqual({ status: 'done' });
    expect(done.agents?.filter((agent) => agent.connected).map((agent) => agent.id)).toEqual([
      'claude',
      'kimi',
      'opencode',
    ]);
  });

  it('keeps the saved Kimi Scope choice when setup runs again', async () => {
    const { provider, setups } = harness({ saved: ['kimi-code'] });
    await ask(provider, { action: 'connect', providerId: 'powercontext', targets: ['kimi'] });
    await finished(provider);
    expect(setups).toEqual([['setup', 'kimi-code', '--json']]);
  });

  it('keeps a Kimi Scope saved in a terminal after the panel last read', async () => {
    const saved: string[] = [];
    const { provider, setups } = harness({ saved });
    await ask(provider, { action: 'list', providerId: 'powercontext' });
    saved.push('kimi-code');
    await ask(provider, { action: 'connect', providerId: 'powercontext', targets: ['kimi'] });
    await finished(provider);
    expect(setups).toEqual([['setup', 'kimi-code', '--json']]);
  });

  it('unselects in Lody the Pi extension its removal deleted, keeping the others', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'powercontext-pi-'));
    const ours = join(directory, 'powercontext.ts');
    const theirs = join(directory, 'other.ts');
    writeFileSync(ours, '');
    writeFileSync(theirs, '');
    const { provider, registered } = harness({
      setup: (args) => {
        if (args.join(' ') === 'setup pi --remove --json') rmSync(ours);
        return undefined;
      },
    });
    registered.add('pi');
    const unselected: string[][] = [];
    const host: MemoryProviderHost = {
      piExtensionSelections: async () => [ours, theirs, join(directory, 'already-missing.ts')],
      unselectPiExtensions: async (paths) => {
        unselected.push([...paths]);
      },
    };
    await handleMemoryProviderRequest(
      { action: 'disconnect', providerId: 'powercontext', targets: ['pi'] },
      [provider],
      host
    );
    const done = await finished(provider);
    expect(done.agents?.find((agent) => agent.id === 'pi')?.connected).toBe(false);
    expect(unselected).toEqual([[ours]]);
    rmSync(directory, { recursive: true });
  });

  it('unselects the Pi extension a failed removal already deleted', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'powercontext-pi-'));
    const ours = join(directory, 'powercontext.ts');
    writeFileSync(ours, '');
    /** PowerContext deletes the package before it drops the connection, which can still fail. */
    const { provider, registered } = harness({
      setup: (args) => {
        if (args.join(' ') !== 'setup pi --remove --json') return undefined;
        rmSync(ours);
        registered.delete('pi');
        return { stdout: '', stderr: 'Could not remove pi', code: 1 };
      },
    });
    registered.add('pi');
    const unselected: string[][] = [];
    const host: MemoryProviderHost = {
      piExtensionSelections: async () => [ours],
      unselectPiExtensions: async (paths) => {
        unselected.push([...paths]);
      },
    };
    await handleMemoryProviderRequest(
      { action: 'disconnect', providerId: 'powercontext', targets: ['pi'] },
      [provider],
      host
    );
    const done = await finished(provider);
    /** Doctor's `package` check already fails, so the row reads as disconnected. */
    expect(done.agents?.find((agent) => agent.id === 'pi')).toMatchObject({ connected: false });
    expect(unselected).toEqual([[ours]]);
    rmSync(directory, { recursive: true });
  });

  it('flags a connected agent whose checks failed, after setup and on every read', async () => {
    const { provider, registered } = harness({
      failing: ['claude-code', 'kimi-code'],
      setup: (args) => {
        registered.add(args[1] ?? '');
        return { stdout: '{"ok":false}', code: 1 };
      },
    });
    const listed = await ask(provider, { action: 'list', providerId: 'powercontext' });
    expect(listed.agents?.find((agent) => agent.id === 'claude')?.notice).toBe('check_failed');
    await ask(provider, { action: 'connect', providerId: 'powercontext', targets: ['kimi', 'pi'] });
    const agents = (await finished(provider)).agents;
    expect(agents?.find((agent) => agent.id === 'kimi')).toMatchObject({
      connected: true,
      notice: 'check_failed',
    });
    expect(agents?.find((agent) => agent.id === 'pi')?.notice).toBe('select_extension');
  });

  it('shares one doctor run across reads until it goes stale', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const { provider, doctored } = harness();
      const list = () => ask(provider, { action: 'list', providerId: 'powercontext' });
      await Promise.all([list(), list()]);
      await list();
      expect(doctored).toHaveLength(1);
      await ask(provider, { action: 'connect', providerId: 'powercontext', targets: ['codex'] });
      await finished(provider);
      const after = await list();
      expect(doctored).toEqual([hosts, ['codex']]);
      expect(after.agents?.find((agent) => agent.id === 'codex')?.connected).toBe(true);
      now.mockReturnValue(1_000_000 + 5 * 60_000);
      await list();
      expect(doctored).toHaveLength(3);
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ['No such option: --remove (Possible options: --ref)', 'provider_outdated'],
    ['Invalid value: --env-file cannot be combined with --remove', 'disconnect_failed'],
  ])('reads a usage error on removal (%s) as %s', async (stderr, notice) => {
    const { provider } = harness({ setup: () => ({ stdout: '', stderr, code: 2 }) });
    await ask(provider, { action: 'disconnect', providerId: 'powercontext', targets: ['claude'] });
    const claude = (await finished(provider)).agents?.find((agent) => agent.id === 'claude');
    expect(claude).toMatchObject({ connected: true, notice });
  });

  it.each([
    ['failed', 'failed'],
    ['ENOENT', 'done'],
  ] as const)('reads again after a job whose re-read %s', async (code, job) => {
    const { provider, doctored } = harness({ silent: { 2: code } });
    await ask(provider, { action: 'connect', providerId: 'powercontext', targets: ['codex'] });
    expect((await finished(provider)).agentsJob).toMatchObject({ status: job });
    const listed = await ask(provider, { action: 'list', providerId: 'powercontext' });
    expect(doctored).toHaveLength(3);
    expect(listed.agents?.find((agent) => agent.id === 'codex')?.connected).toBe(true);
  });

  it('reads fresh on an explicit refresh and never caches a missing CLI', async () => {
    const { provider, doctored } = harness();
    await ask(provider, { action: 'list', providerId: 'powercontext' });
    await ask(provider, { action: 'list', providerId: 'powercontext', fresh: true });
    expect(doctored).toHaveLength(2);
    let missing = 0;
    const absent = createPowerContextMemoryProvider(async () => {
      missing++;
      return { stdout: '', code: 'ENOENT' };
    });
    await ask(absent, { action: 'list', providerId: 'powercontext' });
    await ask(absent, { action: 'list', providerId: 'powercontext' });
    expect(missing).toBe(2);
  });

  it('refuses a relayed request without running the PowerContext CLI', async () => {
    const ran: string[][] = [];
    const record: MemoryCommandRunner = async (args) => {
      ran.push(args);
      return { stdout: '{}' };
    };
    const provider = createPowerContextMemoryProvider(record, record);
    const result = await handleRelayedMemoryProviderRequest(
      { action: 'connect', providerId: 'powercontext', targets: ['claude'] },
      [provider]
    );
    expect(result.status).toBe('error');
    expect(ran).toEqual([]);
  });
});

describe('Lody Memory provider', () => {
  it('registers as ready with an empty catalog and injects no environment variables', async () => {
    expect(memoryEnvironment({ providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'team' })).toEqual(
      {}
    );
    expect(
      applyMemoryEnvironment(
        { PATH: '/usr/bin', NMEM_AGENT_ID: 'stale-agent' },
        { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: 'team' }
      )
    ).toEqual({ PATH: '/usr/bin' });
    expect(
      await handleMemoryProviderRequest({ action: 'list', providerId: LODY_MEMORY_PROVIDER_ID })
    ).toEqual({
      type: 'machine/memory',
      status: 'ready',
      memories: [],
    });
    expect(
      await handleRelayedMemoryProviderRequest({
        action: 'list',
        providerId: LODY_MEMORY_PROVIDER_ID,
      })
    ).toEqual({
      type: 'machine/memory',
      status: 'ready',
      memories: [],
    });
  });

  it('rejects legacy create and update mutations in favor of repository management', async () => {
    const provider = createLodyMemoryProvider();
    await expect(provider.create({ id: 'team', name: 'Team' })).rejects.toThrow(
      /repository management/i
    );
    await expect(provider.update({ id: 'team', name: 'Team' })).rejects.toThrow(
      /repository management/i
    );
    for (const action of ['create', 'update'] as const) {
      const reply = await handleMemoryProviderRequest({
        action,
        providerId: LODY_MEMORY_PROVIDER_ID,
        input: { id: 'team', name: 'Team' },
      });
      expect(reply).toMatchObject({ type: 'machine/memory', status: 'error', memories: [] });
    }
  });
});

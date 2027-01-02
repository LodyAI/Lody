import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const ports = vi.hoisted(() => ({
  login: vi.fn(),
  preflight: vi.fn(),
  host: vi.fn(),
  autostart: vi.fn(),
  decodeOffer: vi.fn(),
  pair: vi.fn(),
  runtimeState: vi.fn(),
}));
vi.mock('@lody/cli-supervisor', async (original) => ({
  ...(await original<typeof import('@lody/cli-supervisor')>()),
  fetchCliRuntimeState: ports.runtimeState,
}));
vi.mock('@/lib/e2ee/remote-pairing', () => ({ decodeRemoteMachineOffer: ports.decodeOffer }));
vi.mock('./machine-pair', async (original) => ({
  ...(await original<typeof import('./machine-pair')>()),
  pairMachineWithOffer: ports.pair,
}));
vi.mock('@/lib/auth', () => ({
  AuthClient: class {},
  performLoginWithAuthCredential: ports.login,
}));
vi.mock('@/lib/cli-platform', () => ({ getCliPlatformKind: () => 'cloud' }));
vi.mock('./daemon-auth-preflight', () => ({ ensureDaemonBackendAuth: ports.preflight }));
vi.mock('@lody/shared/node/local-cli-host-lease', () => ({
  inspectLocalCliHost: ports.host,
  requestLocalCliHostUpgrade: vi.fn(),
  requestLocalCliHostShutdown: vi.fn(),
}));
vi.mock('./daemon-autostart', async (original) => ({
  ...(await original<typeof import('./daemon-autostart')>()),
  registerDaemonAutostart: ports.autostart,
}));
vi.mock('@/lib/command-shim', () => ({
  installCommandShim: vi.fn(async () => ({
    status: 'installed',
    path: '/tmp/lody-managed-test-shim',
    binDir: '/tmp',
    pathOnPath: true,
    pathModified: false,
  })),
}));
import {
  InstallActionRequiredError,
  installManagedDaemon,
  type InstallHostPorts,
} from './daemon-install';
const roots: string[] = [];
beforeEach(() => {
  ports.host.mockResolvedValue(null);
  ports.preflight.mockResolvedValue({ status: 'authenticated' });
  ports.runtimeState.mockResolvedValue({
    backend: { authorization: 'authorized', connection: 'connected' },
    issues: [],
  });
});
afterEach(async () => {
  Reflect.deleteProperty(globalThis, Symbol.for('lody.sea.context'));
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-install-command-'));
  roots.push(root);
  const data = path.join(root, 'profile with spaces');
  vi.stubEnv('LODY_DATA_DIR', data);
  const events = path.join(root, 'events');
  const capsule = path.join(root, 'downloaded');
  const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
  await fs.writeFile(capsule, `#!/bin/sh\nprintf 'started:%s\\n' "$*" >> ${quote(events)}\n`, {
    mode: 0o700,
  });
  Reflect.set(globalThis, Symbol.for('lody.sea.context'), {
    metadata: {
      format: 1,
      product: 'lody-cloud',
      distribution: 'lody-cloud-daemon',
      version: '1.2.3',
      channel: 'stable',
      platform: `${process.platform}-${process.arch}`,
      serviceProtocol: 1,
      payloadSha256: 'a'.repeat(64),
      node: { sha256: 'b'.repeat(64), size: 1, version: '26.13.0' },
    },
    capsulePath: capsule,
    releaseDir: path.join(root, 'payload'),
    nodePath: process.execPath,
  });
  return {
    root,
    data,
    events,
    capsule,
    service: path.join(
      data,
      'daemon-managed',
      process.platform === 'win32' ? 'service.exe' : 'service'
    ),
  };
}
it.skipIf(process.platform === 'win32')(
  'authenticates before starting the installed fixed entry, never passes the credential to its child, and survives unavailable autostart',
  async () => {
    const f = await fixture();
    const credential = 'lody_pair_synthetic_private';
    ports.login.mockImplementation(async () => {
      await fs.appendFile(f.events, 'authenticated\n');
      return { success: true };
    });
    ports.autostart.mockRejectedValue(new Error('No user service manager'));
    await installManagedDaemon({ auth: credential, start: true, autostart: true });
    expect(await fs.readFile(f.service)).toEqual(await fs.readFile(f.capsule));
    expect(await fs.readFile(f.events, 'utf8')).toBe(
      'authenticated\nstarted:daemon start --skip-auth-check\n'
    );
    const record = await fs.readFile(
      path.join(f.data, 'daemon-managed', 'installation.json'),
      'utf8'
    );
    expect(JSON.parse(record).service).toBe(f.service);
    expect(record).not.toContain(credential);
  }
);
it.skipIf(process.platform === 'win32')(
  'surfaces a Linux linger warning in the install summary only when disabled',
  async () => {
    await fixture();
    ports.login.mockResolvedValue({ success: true });
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
    try {
      ports.autostart.mockResolvedValueOnce(
        'Login autostart registered: unit.\nWarning: User lingering is disabled (Linger=no): sudo loginctl enable-linger dmc'
      );
      await installManagedDaemon({ auth: 'lody_pair_synthetic', start: true, autostart: true });
      expect(logs.at(-1)).toContain('Warning:   User lingering is disabled (Linger=no)');
      logs.length = 0;
      ports.autostart.mockResolvedValueOnce(
        'Login autostart registered: unit (user lingering enabled).'
      );
      await installManagedDaemon({ auth: 'lody_pair_synthetic', start: true, autostart: true });
      expect(logs.at(-1)).not.toContain('Warning:');
    } finally {
      spy.mockRestore();
    }
  }
);
it('a rejected credential leaves an installed entry but never registers or starts an unauthorized daemon', async () => {
  const f = await fixture();
  ports.login.mockResolvedValue({ success: false, error: 'Expired synthetic credential' });
  await expect(
    installManagedDaemon({ auth: 'synthetic', start: true, autostart: true })
  ).rejects.toThrow(/Expired/);
  expect(await fs.readFile(f.service)).toEqual(await fs.readFile(f.capsule));
  await expect(fs.access(f.events)).rejects.toThrow();
});
it('an explicit reinstall makes the installed release active even after a remote update selected another', async () => {
  const f = await fixture();
  const selected = path.join(f.data, 'daemon-managed', 'selected.json');
  await fs.mkdir(path.dirname(selected), { recursive: true });
  await fs.writeFile(selected, JSON.stringify({ format: 1, digest: 'd'.repeat(64) }) + '\n');

  await installManagedDaemon({});

  expect(JSON.parse(await fs.readFile(selected, 'utf8'))).toEqual({
    format: 1,
    digest: null,
  });
});
function hostPorts(overrides: Partial<InstallHostPorts>) {
  const stopped: string[] = [];
  const value: InstallHostPorts = {
    interactive: false,
    confirm: async () => false,
    ownsDaemon: (host) => host.mode === 'daemon',
    stopDaemon: async () => {
      stopped.push('daemon-control');
      ports.host.mockResolvedValue(null);
      return { status: 'stopped', pid: 42, attempts: 1 };
    },
    terminate: async (pid) => {
      stopped.push(`pid:${pid}`);
      ports.host.mockResolvedValue(null);
    },
    ownedByCurrentUser: async () => true,
    ...overrides,
  };
  return { ports: value, stopped };
}
const daemonHost = {
  version: 1,
  instanceId: 'i',
  pid: 42,
  mode: 'daemon',
  startedAtMs: 1,
} as const;

it('never stops a running Lody without the owner agreeing, and leaves files and credentials untouched', async () => {
  const f = await fixture();
  for (const mode of ['daemon', 'electron'] as const) {
    ports.host.mockResolvedValue({ ...daemonHost, mode });
    const declined = hostPorts({ interactive: true, confirm: async () => false });
    await expect(installManagedDaemon({ start: true }, declined.ports)).rejects.toThrow(
      /Cancelled/
    );
    const unattended = hostPorts({});
    const attempt = installManagedDaemon({ auth: 'synthetic', start: true }, unattended.ports);
    await expect(attempt).rejects.toBeInstanceOf(InstallActionRequiredError);
    await expect(attempt).rejects.toThrow(/--replace/);
    expect([...declined.stopped, ...unattended.stopped]).toEqual([]);
  }
  await expect(fs.access(path.join(f.data, 'daemon-managed'))).rejects.toThrow();
  expect(ports.login).not.toHaveBeenCalled();
});

it("after the owner agrees, re-running the installer stops this profile's daemon through its control channel, ends any other Host, and installs and starts the new release", async () => {
  const f = await fixture();
  ports.host.mockResolvedValue(daemonHost);
  const own = hostPorts({ interactive: true, confirm: async () => true });
  await installManagedDaemon({ start: true }, own.ports);
  expect(own.stopped).toEqual(['daemon-control']);
  expect(await fs.readFile(f.service)).toEqual(await fs.readFile(f.capsule));

  ports.host.mockResolvedValue({ ...daemonHost, mode: 'electron', pid: 77 });
  const desktop = hostPorts({});
  await installManagedDaemon({ start: true, replace: true }, desktop.ports);
  expect(desktop.stopped).toEqual(['pid:77']);
  expect(await fs.readFile(f.events, 'utf8')).toBe(
    'started:daemon start --skip-auth-check\n'.repeat(2)
  );
});

it('never signals a Host process that belongs to another OS user', async () => {
  await fixture();
  ports.host.mockResolvedValue({ ...daemonHost, mode: 'foreground' });
  const foreign = hostPorts({ ownedByCurrentUser: async () => false });
  await expect(installManagedDaemon({ start: true, replace: true }, foreign.ports)).rejects.toThrow(
    /another OS user/
  );
  expect(foreign.stopped).toEqual([]);
});

it('generic non-interactive installation does not bypass required authentication', async () => {
  const f = await fixture();
  ports.preflight.mockResolvedValue({
    status: 'failed',
    message: 'Use a pairing credential in non-interactive mode',
  });
  await expect(installManagedDaemon({ start: true })).rejects.toThrow(/pairing credential/);
  await expect(fs.access(f.events)).rejects.toThrow();
});

it.skipIf(process.platform === 'win32')(
  'reinstalling a paired encrypted machine keeps its workspace without account sign-in; --auth returns it to the account daemon',
  async () => {
    const f = await fixture();
    const mode = path.join(f.data, 'daemon-service.json');
    await fs.mkdir(f.data, { recursive: true });
    await fs.writeFile(mode, JSON.stringify({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] }));
    ports.preflight.mockResolvedValue({ status: 'failed', message: 'account sign-in required' });

    await installManagedDaemon({ start: true });
    expect(ports.preflight).not.toHaveBeenCalled();
    expect(await fs.readFile(f.events, 'utf8')).toBe('started:daemon start --skip-auth-check\n');
    await expect(fs.access(mode)).resolves.toBeUndefined();

    ports.login.mockResolvedValue({ success: true });
    await installManagedDaemon({ auth: 'lody_pair_synthetic', start: true, replace: true });
    await expect(fs.access(mode)).rejects.toThrow();
  }
);

it.skipIf(process.platform === 'win32')(
  'warns with cloud diagnostics when a paired daemon has not connected to Lody Cloud within the readiness window',
  async () => {
    await fixture();
    ports.login.mockResolvedValue({ success: true });
    const warnings: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      warnings.push(args.map(String).join(' '));
    });
    try {
      let clock = 0;
      const pendingPorts = hostPorts({
        fetchRuntimeState: async () =>
          ({
            backend: { authorization: 'pending', connection: 'disconnected' },
            issues: [
              {
                id: 'sub:1',
                code: 'workspace_subscription_error',
                severity: 'error',
                recoverable: true,
                message: '[fleet] Workspace subscription error: websocket blocked',
                firstSeenAtMs: 0,
                lastSeenAtMs: 0,
                count: 1,
              },
            ],
          }) as never,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        pairingCloudTimeoutMs: 1_000,
        pairingCloudPollIntervalMs: 250,
      });

      expect(
        await installManagedDaemon({ auth: 'lody_pair_synthetic', start: true }, pendingPorts.ports)
      ).toBe(0);
      expect(warnings.some((line) => line.includes('websocket blocked'))).toBe(true);
      expect(warnings.some((line) => line.includes('lody daemon restart'))).toBe(true);

      warnings.length = 0;
      const rejectedPorts = hostPorts({
        fetchRuntimeState: async () =>
          ({
            backend: { authorization: 'rejected', connection: 'disconnected' },
            issues: [
              {
                id: 'auth:1',
                code: 'auth_token_invalid',
                severity: 'fatal',
                recoverable: false,
                message: 'CLI token is invalid or expired.',
                firstSeenAtMs: 0,
                lastSeenAtMs: 0,
                count: 1,
              },
            ],
          }) as never,
      });
      expect(
        await installManagedDaemon(
          { auth: 'lody_pair_synthetic', start: true },
          rejectedPorts.ports
        )
      ).toBe(0);
      expect(warnings.some((line) => line.includes('rejected the machine credential'))).toBe(true);
      expect(warnings.some((line) => line.includes('daemon restart --auth <token>'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  }
);

it.skipIf(process.platform === 'win32')(
  'turns a post-login daemon start failure into an actionable restart instruction',
  async () => {
    const f = await fixture();
    await fs.writeFile(f.capsule, '#!/bin/sh\necho "worker timed out" >&2\nexit 1\n', {
      mode: 0o700,
    });
    ports.login.mockResolvedValue({ success: true });

    const attempt = installManagedDaemon({ auth: 'lody_pair_synthetic', start: true });
    await expect(attempt).rejects.toBeInstanceOf(InstallActionRequiredError);
    await expect(attempt).rejects.toThrow(/daemon logs.*daemon restart/);
  }
);

describe('one-line encrypted pairing (--e2ee-offer)', () => {
  const offer = 'synthetic-e2ee-offer_payload';
  const listFiles = async (dir: string): Promise<string[]> =>
    (await fs.readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));

  it.skipIf(process.platform === 'win32')(
    'installs without account sign-in, hands the command only to pairing, and reports its exit code',
    async () => {
      const f = await fixture();
      ports.decodeOffer.mockResolvedValue({ expiresAt: Date.now() + 60_000 });
      ports.pair.mockImplementation(async () => {
        await fs.appendFile(f.events, 'paired\n');
        return 0;
      });

      expect(await installManagedDaemon({ e2eeOffer: offer })).toBe(0);
      expect(await fs.readFile(f.service)).toEqual(await fs.readFile(f.capsule));
      expect(ports.pair).toHaveBeenCalledWith(offer);
      expect(await fs.readFile(f.events, 'utf8')).toBe('paired\n');
      expect(ports.login).not.toHaveBeenCalled();
      expect(ports.preflight).not.toHaveBeenCalled();
      expect(ports.autostart).not.toHaveBeenCalled();
      for (const file of await listFiles(f.data))
        expect(await fs.readFile(file, 'utf8')).not.toContain(offer);

      ports.pair.mockResolvedValue(1);
      expect(await installManagedDaemon({ e2eeOffer: offer })).toBe(1);
    }
  );

  it.each([
    ['an expired command', { decoded: { expiresAt: 1 } }, /expired/],
    ['an invalid command', { decoded: null }, /invalid or corrupted/],
    ['--auth with the command', { decoded: { expiresAt: Infinity }, auth: 'x' }, /--auth/],
  ])(
    'refuses %s before stopping a running Lody or installing anything',
    async (_name, input, message) => {
      const f = await fixture();
      ports.host.mockResolvedValue(daemonHost);
      if (input.decoded) ports.decodeOffer.mockResolvedValue(input.decoded);
      else ports.decodeOffer.mockRejectedValue(new Error('e2ee_pairing_invalid_command'));
      const agreeing = hostPorts({ interactive: true, confirm: async () => true });
      const attempt = installManagedDaemon(
        { e2eeOffer: offer, ...('auth' in input ? { auth: input.auth } : {}) },
        agreeing.ports
      );
      await expect(attempt).rejects.toBeInstanceOf(InstallActionRequiredError);
      await expect(attempt).rejects.toThrow(message);
      expect(agreeing.stopped).toEqual([]);
      expect(ports.pair).not.toHaveBeenCalled();
      await expect(fs.access(path.join(f.data, 'daemon-managed'))).rejects.toThrow();
    }
  );

  it('asks before replacing a running Lody and says the machine will serve only this workspace', async () => {
    await fixture();
    ports.host.mockResolvedValue(daemonHost);
    ports.decodeOffer.mockResolvedValue({ expiresAt: Date.now() + 60_000 });
    ports.pair.mockResolvedValue(0);
    const questions: string[] = [];
    const declined = hostPorts({
      interactive: true,
      confirm: async (question) => {
        questions.push(question);
        return false;
      },
    });
    await expect(installManagedDaemon({ e2eeOffer: offer }, declined.ports)).rejects.toThrow(
      /Cancelled/
    );
    expect(questions).toEqual([
      'Lody daemon is running (PID 42). Afterwards Lody on this machine serves only the encrypted workspace being paired. Stop it and continue?',
    ]);
    expect(declined.stopped).toEqual([]);
    expect(ports.pair).not.toHaveBeenCalled();
  });
});

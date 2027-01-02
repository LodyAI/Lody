import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalCliHostRecord } from '@lody/shared/node/local-cli-host-lease';
import type { SpawnDaemonRunnerResult } from './daemon-shared';
import {
  formatPairingCard,
  formatVerificationCodeBox,
  sanitizeTerminalText,
} from './machine-pair-format';

const state = vi.hoisted(() => ({
  runnerArgs: [] as string[][],
  runnerResult: { status: 'ready', pid: 4242, instanceId: 'inst-1' } as SpawnDaemonRunnerResult,
  host: null as LocalCliHostRecord | null,
  ownDaemon: null as { pid: number; instanceId: string } | null,
  publishedService: null as string | null,
  autostart: [] as string[],
  autostartResult: null as string | null,
  progress: [] as {
    status: string;
    workspaceName?: string | null;
    accountEmail?: string | null;
    expiresAt?: number;
    location?: { country: string | null; region?: string | null; city: string | null } | null;
  }[],
  workspaceName: null as string | null,
  accountEmail: null as string | null,
  summary: '3f8a1c92 d40b7e11 9a2c4f80 1b6e3d55 7c0a9f24 6e8b1d43 2f5c8a71 e90d4b62',
  keyInstalled: true,
  retryingAfterError: false,
}));

vi.mock('@/lib/cli-platform', () => ({ getCliPlatformKind: () => 'cloud' }));
vi.mock('@/lib/machine-identity', () => ({ getOrCreateMachineId: () => 'synthetic-machine' }));
vi.mock('@/utils/logger', () => ({
  getLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));
vi.mock('@/lib/cloud-cli-port', () => ({
  createCloudE2eePort: () => ({}),
  createCloudRemoteMachinePairingClaim: () => async () => ({}),
  createCloudRemoteMachinePairingDescribe: () => async () => null,
}));
vi.mock('@/lib/e2ee/remote-pairing', () => ({
  decodeRemoteMachineOffer: () => ({
    workspaceId: 'ws-1',
    accountId: 'acct-1',
    deploymentUrl: 'https://deployment.invalid',
    ingressUrl: 'https://ingress.invalid',
  }),
  pairRemoteMachineLegacy: async (options: { show: (value: object) => void }) => {
    for (const value of state.progress)
      options.show({
        summary: state.summary,
        protection: 'file',
        workspaceName: state.workspaceName,
        accountEmail: state.accountEmail,
        ...value,
      });
    return {
      reference: 'acct-1/ws-1',
      workspaceId: 'ws-1',
      workspaceName: state.workspaceName,
      accountEmail: state.accountEmail,
      machineId: 'synthetic-machine',
      summary: state.summary,
      keyInstalled: state.keyInstalled,
      retryingAfterError: state.retryingAfterError,
    };
  },
}));
vi.mock('./daemon-shared', () => ({
  readPidFileRecord: () =>
    state.ownDaemon ? { version: 1, controlToken: 't', startedAtMs: 1, ...state.ownDaemon } : null,
  spawnDaemonRunnerAndAwaitReady: async (args: string[]) => {
    state.runnerArgs.push(args);
    return state.runnerResult;
  },
}));
vi.mock('@lody/shared/node/local-cli-host-lease', () => ({
  inspectLocalCliHost: async () => state.host,
}));
vi.mock('@/lib/managed-daemon-release', () => ({
  resolvePublishedManagedService: () => state.publishedService,
}));
vi.mock('./daemon-autostart', async (original) => ({
  ...(await original<typeof import('./daemon-autostart')>()),
  registerDaemonAutostart: async (options: { service: string; dataDir: string }) => {
    state.autostart.push(`${options.service} ${options.dataDir}`);
    return state.autostartResult ?? `Login autostart registered for ${options.service}`;
  },
}));
vi.mock('./daemon-install', () => ({
  describeHost: (host: LocalCliHostRecord) =>
    host.mode === 'electron'
      ? { name: 'Lody desktop app', howToStop: 'quit it' }
      : { name: 'Lody daemon', howToStop: 'run `lody daemon stop`' },
}));

describe('machine pair command', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  let dataDir: string;
  const output = () =>
    [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .map(([line]: unknown[]) => String(line))
      .join('\n');
  const recordedMode = () =>
    JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon-service.json'), 'utf8')) as unknown;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-machine-pair-test-'));
    vi.stubEnv('LODY_DATA_DIR', dataDir);
    state.runnerArgs = [];
    state.runnerResult = { status: 'ready', pid: 4242, instanceId: 'inst-1' };
    state.host = null;
    state.ownDaemon = null;
    state.publishedService = null;
    state.autostart = [];
    state.autostartResult = null;
    state.progress = [];
    state.workspaceName = null;
    state.accountEmail = null;
    state.summary = '3f8a1c92 d40b7e11 9a2c4f80 1b6e3d55 7c0a9f24 6e8b1d43 2f5c8a71 e90d4b62';
    state.keyInstalled = true;
    state.retryingAfterError = false;
    process.exitCode = undefined;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('runs the paired workspace as the background service and keeps it for login/boot starts', async () => {
    state.publishedService = '/managed/service';
    state.workspaceName = 'Acme Engineering';
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(state.autostart).toEqual([`/managed/service ${dataDir}`]);
    expect(state.runnerArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(output()).toContain('Connected');
    expect(output()).toContain('PID 4242');
    expect(output()).toContain('Acme Engineering');
    expect(output()).not.toContain('/managed/service');
    expect(output()).not.toContain('Linger');
    expect(process.exitCode).toBe(0);
  });

  it('surfaces a Linux linger warning in the pairing success summary', async () => {
    state.publishedService = '/managed/service';
    state.autostartResult =
      'Login autostart registered: unit.\nWarning: User lingering is disabled (Linger=no): sudo loginctl enable-linger dmc (not root).';
    const { machinePairCommand } = await import('./machine-pair');
    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });
    expect(output()).toContain('Linger');
    expect(output()).toContain('sudo loginctl enable-linger dmc');
    expect(process.exitCode).toBe(0);
  });

  it('starts the service at approval when the key has not arrived, and says it keeps waiting', async () => {
    state.keyInstalled = false;
    state.publishedService = '/managed/service';
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(state.autostart).toEqual([`/managed/service ${dataDir}`]);
    expect(state.runnerArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(output()).toContain('Approved');
    expect(output()).toContain('waiting for workspace key');
    expect(output()).toContain('PID 4242');
    expect(process.exitCode).toBe(0);
  });

  it('starts the service when finishing setup after approval hit a temporary error', async () => {
    state.keyInstalled = false;
    state.retryingAfterError = true;
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(state.runnerArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(output()).toContain('keeps retrying in the background');
    expect(process.exitCode).toBe(0);
  });

  it('switches nothing while a Host runs: no mode record, no autostart, only the explicit command', async () => {
    state.publishedService = '/managed/service';
    state.host = { mode: 'daemon', pid: 77, instanceId: 'old' } as LocalCliHostRecord;
    state.ownDaemon = { pid: 77, instanceId: 'old' };
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(fs.existsSync(path.join(dataDir, 'daemon-service.json'))).toBe(false);
    expect(state.autostart).toEqual([]);
    expect(state.runnerArgs).toEqual([]);
    expect(output()).toContain(
      'To switch it, run: lody daemon restart --paired-workspace acct-1/ws-1'
    );
    expect(output()).toContain('serves only this encrypted workspace');
    expect(process.exitCode).toBe(1);

    state.host = { mode: 'electron', pid: 78, instanceId: 'app' } as LocalCliHostRecord;
    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });
    expect(fs.existsSync(path.join(dataDir, 'daemon-service.json'))).toBe(false);
    expect(state.autostart).toEqual([]);
    expect(state.runnerArgs).toEqual([]);
    expect(output()).toContain(
      'first quit it, then run: lody daemon start --paired-workspace acct-1/ws-1'
    );
  });

  it('reports a service that did not become ready, with the command that retries it', async () => {
    state.runnerResult = { status: 'runner_exited', runnerPid: 9 };
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(output()).toMatch(/the background service did not start/);
    expect(output()).toMatch(/the service exited before it became ready/);
    expect(output()).toContain("Check 'lody daemon logs', then run: lody daemon start");
    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(process.exitCode).toBe(1);
  });

  it('renders one highlighted verification card with workspace, location, and NOT CONNECTED status without duplicate spam', async () => {
    const frankfurt = { country: 'DE', region: 'Hesse', city: 'Frankfurt' };
    state.workspaceName = 'Acme Engineering';
    state.accountEmail = 'alice@acme.com';
    state.progress = [
      { status: 'connecting' },
      { status: 'retrying' },
      { status: 'retrying' },
      { status: 'claimed', location: frankfurt },
      { status: 'claimed', location: frankfurt },
      { status: 'admitting' },
      { status: 'admitted' },
      { status: 'waiting-for-key' },
    ];
    const { machinePairCommand } = await import('./machine-pair');
    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    const printed = logSpy.mock.calls.map(([line]: unknown[]) => String(line)).join('\n');
    expect(printed).toContain('Acme Engineering');
    expect(printed).toContain('(alice@acme.com)');
    expect(printed).toContain('Frankfurt, Hesse, DE');
    expect(printed).toContain('Verification Code');
    expect(printed).toContain('3f8a1c92   d40b7e11   9a2c4f80   1b6e3d55');
    expect(printed).toContain('7c0a9f24   6e8b1d43   2f5c8a71   e90d4b62');
    expect(printed).toContain('[ NOT CONNECTED ]  Waiting for approval in Lody');
    expect(printed).toContain('Local file (0600)');
    expect(printed.split('3f8a1c92   d40b7e11')).toHaveLength(2);
    expect(printed.split('Connection interrupted — retrying...')).toHaveLength(2);
    expect(printed.split('Match this code in Lody to approve')).toHaveLength(2);
    expect(printed).toContain('Recording approval in Lody...');
    expect(printed).toContain('Approved — installing workspace key...');
    expect(printed).toContain('Approved — waiting for workspace key (keep Lody open)...');
    expect(printed).not.toContain('Pairing: connecting');
    expect(printed).not.toContain('Pairing: claimed');
  });

  it('names the account and workspace before the command is claimed', async () => {
    state.workspaceName = 'Acme\x1b[31m Engineering';
    state.accountEmail = 'alice@acme.com';
    state.progress = [{ status: 'connecting' }];
    const { machinePairCommand } = await import('./machine-pair');
    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    const printed = logSpy.mock.calls.map(([line]: unknown[]) => String(line)).join('\n');
    expect(printed).toContain('Acme\\x1b[31m Engineering');
    expect(printed).toContain('alice@acme.com');
    expect(printed).toContain('Reported by the Lody server');
    expect(printed).not.toContain('Verification Code');
  });

  it('prints the IDs with a warning when the names cannot be confirmed, and continues', async () => {
    state.progress = [{ status: 'connecting' }];
    const { machinePairCommand } = await import('./machine-pair');
    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    const printed = logSpy.mock.calls.map(([line]: unknown[]) => String(line)).join('\n');
    expect(printed).toContain('acct-1');
    expect(printed).toContain('ws-1');
    expect(printed).toContain('could not confirm');
    expect(process.exitCode).toBe(0);
  });

  it('escapes untrusted control characters in server-reported metadata so terminal escapes cannot be injected', () => {
    const card = formatPairingCard({
      workspaceId: 'ws-1',
      workspaceName: 'Evil\x1b[31mName\nFake',
      accountEmail: 'a@b.com\r\x1b[2J',
      location: { city: 'Berlin\x1b[0m', region: 'Berlin', country: 'DE' },
      summary: '3f8a1c92 d40b7e11 9a2c4f80 1b6e3d55 7c0a9f24 6e8b1d43 2f5c8a71 e90d4b62',
      protection: 'file',
      color: false,
    });
    expect(card).not.toContain('\x1b');
    expect(card).toContain('Evil\\x1b[31mName\\nFake');
    expect(card).toContain('a@b.com\\r\\x1b[2J');
    expect(card).toContain('Berlin\\x1b[0m, Berlin, DE  (estimated)');
    expect(sanitizeTerminalText('a\tb\nc')).toBe('a\\tb\\nc');
    expect(
      formatVerificationCodeBox(
        '3f8a1c92 d40b7e11 9a2c4f80 1b6e3d55 7c0a9f24 6e8b1d43 2f5c8a71 e90d4b62',
        { color: true }
      )
    ).toContain('\x1b[');
  });
});

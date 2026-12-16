import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalCliHostRecord } from '@lody/shared/node/local-cli-host-lease';
import type { SpawnDaemonRunnerResult } from './daemon-shared';

const state = vi.hoisted(() => ({
  runnerArgs: [] as string[][],
  runnerResult: { status: 'ready', pid: 4242, instanceId: 'inst-1' } as SpawnDaemonRunnerResult,
  host: null as LocalCliHostRecord | null,
  ownDaemon: null as { pid: number; instanceId: string } | null,
  publishedService: null as string | null,
  autostart: [] as string[],
  progress: [] as { status: string; location?: { country: string | null; city: string | null } }[],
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
}));
vi.mock('@/lib/e2ee/remote-pairing', () => ({
  decodeRemoteMachineOffer: () => ({
    workspaceId: 'ws-1',
    deploymentUrl: 'https://deployment.invalid',
    ingressUrl: 'https://ingress.invalid',
  }),
  pairRemoteMachineLegacy: async (options: { show: (value: object) => void }) => {
    for (const value of state.progress)
      options.show({ summary: 'ABCD-1234', protection: 'file', ...value });
    return {
      reference: 'acct-1/ws-1',
      workspaceId: 'ws-1',
      machineId: 'synthetic-machine',
      summary: 'ABCD-1234',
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
vi.mock('./daemon-autostart', () => ({
  registerDaemonAutostart: async (options: { service: string; dataDir: string }) => {
    state.autostart.push(`${options.service} ${options.dataDir}`);
    return `Login autostart registered for ${options.service}`;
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
    state.progress = [];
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
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(state.autostart).toEqual([`/managed/service ${dataDir}`]);
    expect(state.runnerArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(output()).toMatch(/Running in the background \(PID 4242\)/);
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
    expect(output()).not.toContain('Current workspace key installed');
    expect(output()).toMatch(
      /Running in the background, waiting for the workspace key \(PID 4242\)/
    );
    expect(process.exitCode).toBe(0);
  });

  it('starts the service when finishing setup after approval hit a temporary error', async () => {
    state.keyInstalled = false;
    state.retryingAfterError = true;
    const { machinePairCommand } = await import('./machine-pair');

    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(state.runnerArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(output()).toContain('Lody is continuing in the background');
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

    expect(output()).toMatch(/did not start: the service exited before it became ready/);
    expect(output()).toContain("Check 'lody daemon logs', then run: lody daemon start");
    expect(recordedMode()).toEqual({ version: 1, pairedWorkspaces: ['acct-1/ws-1'] });
    expect(process.exitCode).toBe(1);
  });

  it('tells the terminal user which step each wait needs, once per change', async () => {
    const helsinki = { country: 'FI', city: 'Helsinki' };
    state.progress = [
      { status: 'connecting' },
      { status: 'retrying' },
      { status: 'retrying' },
      { status: 'claimed', location: helsinki },
      { status: 'claimed', location: helsinki },
      { status: 'admitted' },
      { status: 'waiting-for-key' },
    ];
    const { machinePairCommand } = await import('./machine-pair');
    await machinePairCommand.parseAsync(['--offer', 'synthetic-offer'], { from: 'user' });

    const output = logSpy.mock.calls.map(([line]: unknown[]) => String(line)).join('\n');
    const step = (status: string) => {
      const [, ...after] = output.split(`Pairing: ${status}\n`);
      expect(after).toHaveLength(1);
      return after[0]!.split('\n')[0]!;
    };
    expect(step('retrying')).toMatch(/retrying automatically/i);
    expect(step('claimed')).toMatch(/Lody app.*compare.*summary.*authorize/i);
    expect(step('waiting-for-key')).toMatch(/keep .*open/i);
    expect(output.split('ABCD-1234')).toHaveLength(2);
    expect(output).toContain('Helsinki, FI');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { CliRunResult, LaunchHandle } from '@lody/cli-supervisor';
import type { LocalCliHostEndpoint } from '@lody/shared/node/local-cli-host-lease';
import { FakeProcessTable } from '@lody/shared/node/process-testing';
import { toShared } from '@/platform/process-options';
import {
  readManagedOperation,
  saveManagedOperation,
  type SeaContext,
} from '@/lib/managed-daemon-release';
import { EXIT_CODE_REMOTE_UPGRADE } from '@/lib/machine-lifecycle';
import { readPidFileRecord, type DaemonRunnerLaunchOutcome } from './daemon-shared';
import { runDaemonRunner, type DaemonRunnerDeps } from './daemon-runner';
import { recordPairedWorkspaceService } from './daemon-service-mode';

const tempDirs: string[] = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-daemon-runner-test-'));
  tempDirs.push(dir);
  return dir;
}

async function createHostEndpoint(): Promise<LocalCliHostEndpoint> {
  if (process.platform === 'win32') {
    return { kind: 'pipe', path: `\\\\.\\pipe\\lody-runner-test-${randomUUID()}` };
  }
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to allocate port');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return { kind: 'tcp', host: '127.0.0.1', port: addr.port };
}

function createFakeWorkerHandle(pid: number) {
  let resolveResult!: (value: CliRunResult) => void;
  const result = new Promise<CliRunResult>((resolve) => {
    resolveResult = resolve;
  });
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    connected: true,
    kill: () => true,
    send: () => true,
  }) as unknown as ChildProcess;
  const handle: LaunchHandle & { terminate: () => Promise<void> } = {
    child,
    result,
    processGroup: true,
    requestShutdown: () => {
      Object.assign(child, { exitCode: 0 });
      resolveResult({ code: 0, stdout: '', stderr: '' });
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    },
    terminate: async () => {},
  };
  return {
    handle,
    exitWith: (runResult: CliRunResult) => {
      if (runResult.code === null) {
        Object.assign(child, { signalCode: runResult.signal ?? 'SIGTERM' });
      } else {
        Object.assign(child, { exitCode: runResult.code });
      }
      resolveResult(runResult);
      child.emit('exit', runResult.code, child.signalCode);
      child.emit('close', runResult.code, child.signalCode);
    },
  };
}

function makeSeaContext(root: string): SeaContext {
  const hash = 'a'.repeat(64);
  return {
    metadata: {
      format: 1,
      product: 'lody-oss',
      distribution: 'lody-oss',
      version: '1.0.0',
      channel: 'stable',
      platform: `${process.platform}-${process.arch}`,
      serviceProtocol: 1,
      payloadSha256: hash,
      node: { sha256: hash, size: 100, version: '26.13.0' },
    },
    nodePath: process.execPath,
    releaseDir: root,
    capsulePath: path.join(root, 'capsule'),
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

describe('daemon-runner lifecycle', () => {
  beforeEach(() => {
    vi.stubEnv('LODY_DATA_DIR', createTempDataDir());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips --auth credentials from both daemon.pid startArgs and launched worker argv (C3)', async () => {
    const endpoint = await createHostEndpoint();
    const pidFilePath = path.join(process.env.LODY_DATA_DIR!, 'daemon.pid');
    const seenWorkerArgs: string[][] = [];
    const worker = createFakeWorkerHandle(2001);

    const runner = await runDaemonRunner(
      ['--auth', 'SECRET', '--auth=INLINE_SECRET', '--machine-name', 'box1', '--debug'],
      {
        seaContext: null,
        hostEndpoint: endpoint,
        pidFilePath,
        isWorkerAlive: async () => false,
        fetchRuntimeState: async () => null,
        launchWorker: (args) => {
          seenWorkerArgs.push(args);
          return worker.handle;
        },
        keepAlive: false,
        registerSignalHandlers: false,
        exit: () => {},
      }
    );

    expect(runner).toBeDefined();
    expect(readPidFileRecord(pidFilePath)?.startArgs).toEqual([
      '--machine-name',
      'box1',
      '--debug',
    ]);
    expect(seenWorkerArgs).toEqual([['--machine-name', 'box1', '--debug']]);

    await runner!.shutdown('SIGTERM');
    expect(await runner!.waitForExit).toBe(0);
  });

  it('reopens the recorded encrypted workspace when a service manager launches it without arguments', async () => {
    const dataDir = process.env.LODY_DATA_DIR!;
    const endpoint = await createHostEndpoint();
    const pidFilePath = path.join(dataDir, 'daemon.pid');
    recordPairedWorkspaceService('acct-1/ws-1');
    const seenWorkerArgs: string[][] = [];
    const worker = createFakeWorkerHandle(2002);

    const runner = await runDaemonRunner([], {
      seaContext: null,
      hostEndpoint: endpoint,
      pidFilePath,
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      launchWorker: (args) => {
        seenWorkerArgs.push(args);
        return worker.handle;
      },
      keepAlive: false,
      registerSignalHandlers: false,
      exit: () => {},
    });

    expect(seenWorkerArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(readPidFileRecord(pidFilePath)?.startArgs).toEqual([
      '--paired-workspace',
      'acct-1/ws-1',
    ]);

    await runner!.shutdown('SIGTERM');
    expect(await runner!.waitForExit).toBe(0);
  });

  it('refuses to guess a mode from an unreadable service mode record', async () => {
    const dataDir = process.env.LODY_DATA_DIR!;
    const endpoint = await createHostEndpoint();
    fs.writeFileSync(path.join(dataDir, 'daemon-service.json'), '{"version":1}');
    const outcomes: DaemonRunnerLaunchOutcome[] = [];
    const exits: number[] = [];
    let workerLaunched = false;

    const runner = await runDaemonRunner([], {
      seaContext: null,
      hostEndpoint: endpoint,
      pidFilePath: path.join(dataDir, 'daemon.pid'),
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      launchWorker: () => {
        workerLaunched = true;
        return createFakeWorkerHandle(2003).handle;
      },
      launchOutcomePending: true,
      reportLaunchOutcome: (outcome) => outcomes.push(outcome),
      keepAlive: false,
      registerSignalHandlers: false,
      exit: (code) => exits.push(code),
    });

    expect(runner).toBeUndefined();
    expect(workerLaunched).toBe(false);
    expect(exits).toEqual([1]);
    expect(outcomes).toEqual([
      {
        status: 'error',
        message: expect.stringContaining('daemon service mode record is invalid'),
      },
    ]);
    expect(readPidFileRecord(path.join(dataDir, 'daemon.pid'))).toBeNull();
  });

  it('refuses to start beside a Rust daemon that never took the Host lease, and frees the lease', async () => {
    const dataDir = process.env.LODY_DATA_DIR!;
    const endpoint = await createHostEndpoint();
    const outcomes: DaemonRunnerLaunchOutcome[] = [];
    const exits: number[] = [];
    let workerLaunched = false;
    const deps: DaemonRunnerDeps = {
      seaContext: null,
      hostEndpoint: endpoint,
      pidFilePath: path.join(dataDir, 'daemon.pid'),
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      launchWorker: () => {
        workerLaunched = true;
        return createFakeWorkerHandle(2004).handle;
      },
      launchOutcomePending: true,
      reportLaunchOutcome: (outcome) => outcomes.push(outcome),
      keepAlive: false,
      registerSignalHandlers: false,
      exit: (code) => exits.push(code),
    };
    const controlSocketPath = path.join(dataDir, 'run', 'c.sock');
    fs.mkdirSync(path.dirname(controlSocketPath), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'run', 'daemon.json'),
      JSON.stringify({ pid: 4242, controlSocketPath })
    );
    const rustDaemon = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => rustDaemon.listen(controlSocketPath, resolve));

    expect(await runDaemonRunner([], deps)).toBeUndefined();
    expect(workerLaunched).toBe(false);
    expect(exits).toEqual([1]);
    expect(outcomes).toEqual([{ status: 'occupied', ownerMode: 'daemon', ownerPid: 4242 }]);

    // Once that daemon is gone its leftover metadata blocks nothing, and the lease is free.
    await new Promise<void>((resolve) => rustDaemon.close(() => resolve()));
    const runner = await runDaemonRunner([], deps);
    expect(workerLaunched).toBe(true);
    await runner!.shutdown('SIGTERM');
    expect(await runner!.waitForExit).toBe(0);
  });

  it('waits for an in-flight decideExit on stop and records a non-blocking failed phase (C2)', async () => {
    const dataDir = process.env.LODY_DATA_DIR!;
    const sea = makeSeaContext(dataDir);
    const endpoint = await createHostEndpoint();
    const pidFilePath = path.join(dataDir, 'daemon.pid');
    const worker = createFakeWorkerHandle(3001);
    const digest = 'b'.repeat(64);
    const releaseDir = path.join(dataDir, 'daemon-managed', 'releases', digest);
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(path.join(releaseDir, 'manifest.json'), '{}', 'utf8');

    let resolveCheck!: () => void;
    const checkStarted = new Promise<void>((resolve) => {
      resolveCheck = resolve;
    });
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });

    const runner = await runDaemonRunner([], {
      seaContext: sea,
      hostEndpoint: endpoint,
      pidFilePath,
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      launchWorker: (_args, identity, managed) => {
        // Confirm worker drained cleanly before exiting 43.
        queueMicrotask(() => managed?.drained());
        return worker.handle;
      },
      verifyRelease: () => ({
        format: 1,
        product: 'lody-oss',
        channel: 'stable',
        version: '1.0.1',
        platform: sea.metadata.platform,
        payloadSha256: 'c'.repeat(64),
        launcherProtocol: 1,
        capsule: {
          url: 'https://example.invalid/c',
          contentSha256: digest,
          contentSize: 10,
          size: 10,
        },
        node: {
          url: 'https://example.invalid/n',
          version: '26.13.0',
          contentSha256: 'd'.repeat(64),
          contentSize: 10,
        },
      }),
      checkReleaseFiles: async () => {
        resolveCheck();
        await checkGate;
      },
      keepAlive: false,
      registerSignalHandlers: false,
      exit: () => {},
    });
    expect(runner).toBeDefined();

    // Persist a waiting operation bound to this runner's instanceId.
    const pidRecord = readPidFileRecord(pidFilePath)!;
    await saveManagedOperation({
      format: 1,
      requestId: 'req-c2',
      machineId: 'mach-1',
      serviceInstanceId: pidRecord.instanceId,
      targetVersion: '1.0.1',
      releaseDigest: digest,
      previousVersion: '1.0.0',
      requestedTarget: '1.0.1',
      phase: 'waiting',
    });

    // Worker exits 43 for managed upgrade; decideExit suspends inside checkReleaseFiles.
    await flushMicrotasks();
    worker.exitWith({ code: EXIT_CODE_REMOTE_UPGRADE, stdout: '', stderr: '' });
    await checkStarted;

    // Trigger stop while decideExit is suspended; finish must wait for decideExit to settle.
    const stopping = runner!.shutdown('SIGTERM');
    await flushMicrotasks();
    releaseCheck();
    await stopping;

    expect(await runner!.waitForExit).toBe(0);
    expect(runner!.hasHostLease()).toBe(false);
    expect(readPidFileRecord(pidFilePath)).toBeNull();
    expect((await readManagedOperation('req-c2'))?.phase).toBe('failed');

    // A subsequent SEA startup must NOT block.
    const outcomes: DaemonRunnerLaunchOutcome[] = [];
    const secondWorker = createFakeWorkerHandle(3002);
    const second = await runDaemonRunner([], {
      seaContext: sea,
      hostEndpoint: await createHostEndpoint(),
      pidFilePath,
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      launchWorker: () => secondWorker.handle,
      launchOutcomePending: true,
      reportLaunchOutcome: (outcome) => outcomes.push(outcome),
      keepAlive: false,
      registerSignalHandlers: false,
      exit: () => {},
    });
    expect(second).toBeDefined();
    expect(outcomes).toEqual([]); // Still waiting for ready, not blocked error.
    await second!.shutdown('SIGTERM');
  });

  it('records rolled-back on confirmed stop during rollback-stop and reports launch error on blocked startup (C2)', async () => {
    const dataDir = process.env.LODY_DATA_DIR!;
    const sea = makeSeaContext(dataDir);
    const endpoint = await createHostEndpoint();
    const pidFilePath = path.join(dataDir, 'daemon.pid');
    const digest = 'e'.repeat(64);
    const releaseDir = path.join(dataDir, 'daemon-managed', 'releases', digest);
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(path.join(releaseDir, 'manifest.json'), '{}', 'utf8');

    const firstWorker = createFakeWorkerHandle(3101);
    const candidateWorker = createFakeWorkerHandle(3102);
    const rollbackWorker = createFakeWorkerHandle(3103);
    const workers = [firstWorker, candidateWorker, rollbackWorker];
    let idx = 0;
    let resolveCandidateSpawned!: () => void;
    const candidateSpawned = new Promise<void>((resolve) => {
      resolveCandidateSpawned = resolve;
    });
    let resolveRollbackSpawned!: () => void;
    const rollbackSpawned = new Promise<void>((resolve) => {
      resolveRollbackSpawned = resolve;
    });

    const runner = await runDaemonRunner([], {
      seaContext: sea,
      hostEndpoint: endpoint,
      pidFilePath,
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      launchWorker: (_args, _id, managed) => {
        const currentIdx = idx;
        const current = workers[idx++]!;
        queueMicrotask(() => managed?.drained());
        if (currentIdx === 1) resolveCandidateSpawned();
        if (currentIdx === 2) resolveRollbackSpawned();
        return current.handle;
      },
      verifyRelease: () => ({
        format: 1,
        product: 'lody-oss',
        channel: 'stable',
        version: '1.0.2',
        platform: sea.metadata.platform,
        payloadSha256: 'f'.repeat(64),
        launcherProtocol: 1,
        capsule: {
          url: 'https://example.invalid/c',
          contentSha256: digest,
          contentSize: 10,
          size: 10,
        },
        node: {
          url: 'https://example.invalid/n',
          version: '26.13.0',
          contentSha256: 'a'.repeat(64),
          contentSize: 10,
        },
      }),
      checkReleaseFiles: async () => {},
      keepAlive: false,
      registerSignalHandlers: false,
      exit: () => {},
    });
    expect(runner).toBeDefined();
    const pidRecord = readPidFileRecord(pidFilePath)!;
    await saveManagedOperation({
      format: 1,
      requestId: 'req-rollback',
      machineId: 'mach-1',
      serviceInstanceId: pidRecord.instanceId,
      targetVersion: '1.0.2',
      releaseDigest: digest,
      previousVersion: '1.0.0',
      requestedTarget: '1.0.2',
      phase: 'waiting',
    });

    await flushMicrotasks();
    firstWorker.exitWith({ code: EXIT_CODE_REMOTE_UPGRADE, stdout: '', stderr: '' });
    await candidateSpawned;
    expect((await readManagedOperation('req-rollback'))?.phase).toBe('observing');

    // Candidate fails, entering rollback-stop and spawning retained release.
    candidateWorker.exitWith({ code: 1, stdout: '', stderr: 'candidate crash' });
    await rollbackSpawned;
    expect((await readManagedOperation('req-rollback'))?.phase).toBe('rollback-stop');

    // Operator stops daemon while rollback worker is running -> termination confirmed -> rolled-back.
    await runner!.shutdown('SIGTERM');
    expect(await runner!.waitForExit).toBe(0);
    expect((await readManagedOperation('req-rollback'))?.phase).toBe('rolled-back');

    // Now verify blocked startup branch reports an explicit launch error instead of timing out.
    await saveManagedOperation({
      format: 1,
      requestId: 'req-blocked',
      machineId: 'mach-1',
      serviceInstanceId: 'crashed-instance',
      targetVersion: '1.0.3',
      releaseDigest: digest,
      previousVersion: '1.0.0',
      requestedTarget: '1.0.3',
      phase: 'observing',
    });
    const blockedOutcomes: DaemonRunnerLaunchOutcome[] = [];
    const blockedRunner = await runDaemonRunner([], {
      seaContext: sea,
      hostEndpoint: await createHostEndpoint(),
      pidFilePath,
      launchOutcomePending: true,
      reportLaunchOutcome: (outcome) => blockedOutcomes.push(outcome),
      keepAlive: false,
      registerSignalHandlers: false,
      exit: () => {},
    });
    expect(blockedRunner).toBeUndefined();
    expect(blockedOutcomes).toEqual([
      {
        status: 'error',
        message:
          'Interrupted managed update: descendant ownership needs explicit recovery; no replacement was started.',
      },
    ]);
  });

  it('retains Host lease and PID record on non-SEA shutdown when worker termination is unconfirmed (C4)', async () => {
    vi.useFakeTimers();
    const dataDir = process.env.LODY_DATA_DIR!;
    const pidFilePath = path.join(dataDir, 'daemon.pid');
    const table = new FakeProcessTable();
    const exits: number[] = [];

    const runner = await runDaemonRunner([], {
      seaContext: null,
      hostEndpoint: await createHostEndpoint(),
      pidFilePath,
      isWorkerAlive: async () => false,
      fetchRuntimeState: async () => null,
      processOptions: toShared({ nodeProcess: table.api }),
      terminationGraceMs: 100,
      forceKillWaitMs: 100,
      launchWorker: () => {
        table.queueSpawn({ ignores: ['SIGTERM', 'SIGKILL'] });
        const child = table.api.spawn('lody', ['start'], { detached: true });
        const result = new Promise<CliRunResult>((resolve) => {
          child.once('close', (code: number | null, signal: NodeJS.Signals | null) =>
            resolve({ code, signal, stdout: '', stderr: '' })
          );
        });
        return {
          child,
          result,
          processGroup: true,
          terminate: async () => {},
        };
      },
      keepAlive: false,
      registerSignalHandlers: false,
      exit: (code) => exits.push(code),
    });

    expect(runner).toBeDefined();
    expect(readPidFileRecord(pidFilePath)).not.toBeNull();
    expect(runner!.hasHostLease()).toBe(true);

    const stopPromise = runner!.shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(500);
    await stopPromise;

    expect(exits).toEqual([]);
    expect(runner!.hasHostLease()).toBe(true);
    expect(readPidFileRecord(pidFilePath)).not.toBeNull();

    // Clean up host lease before next test.
    const pid = runner!.supervisor.getActiveChild()!.pid!;
    table.exitOnItsOwn(pid);
    await runner!.shutdown('SIGTERM');
    expect(exits).toEqual([0]);
    expect(runner!.hasHostLease()).toBe(false);
    expect(readPidFileRecord(pidFilePath)).toBeNull();
  });
});

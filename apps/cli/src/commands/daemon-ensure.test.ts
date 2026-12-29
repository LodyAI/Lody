import { describe, expect, it } from 'vitest';
import type { LocalCliHostMode } from '@lody/shared/node/local-cli-host-lease';
import { ensureDaemon, type DaemonEnsurePorts } from './daemon-ensure';
import type { SpawnDaemonRunnerResult } from './daemon-shared';

function harness(
  fake: {
    host?: LocalCliHostMode;
    running?: string | null;
    published?: boolean;
    paired?: boolean;
    start?: SpawnDaemonRunnerResult;
  } = {}
) {
  const events: string[] = [];
  const record = (event: string) => async () => void events.push(event);
  const ports: DaemonEnsurePorts = {
    cliVersion: '1.1.0',
    inspectHost: async () =>
      fake.host
        ? { version: 1, instanceId: 'host', pid: 42, mode: fake.host, startedAtMs: 1 }
        : null,
    runningVersion: async () => fake.running ?? null,
    hasPairedWorkspaceService: () => fake.paired ?? false,
    servicePublished: () => fake.published ?? false,
    download: record('download'),
    install: record('install'),
    signIn: record('sign-in'),
    start: async () => {
      events.push('start');
      return fake.start ?? { status: 'ready', pid: 43, instanceId: 'daemon' };
    },
    requestUpgrade: record('upgrade'),
  };
  return { events, ensure: (downloadOnly = false) => ensureDaemon({ downloadOnly }, ports) };
}

describe('daemon ensure', () => {
  it('installs only when no managed service is published, and signs in before starting', async () => {
    const fresh = harness();
    await fresh.ensure();
    expect(fresh.events).toEqual(['install', 'sign-in', 'start']);

    const installed = harness({ published: true });
    await installed.ensure();
    expect(installed.events).toEqual(['sign-in', 'start']);
  });

  it('queues an update only for a daemon older than the desktop', async () => {
    const outcomes: Record<string, string[]> = {};
    for (const running of ['1.0.0', '1.1.0', '1.2.0', null]) {
      const { events, ensure } = harness({ host: 'daemon', running, published: true });
      await ensure();
      outcomes[String(running)] = events;
    }
    expect(outcomes).toEqual({ '1.0.0': ['upgrade'], '1.1.0': [], '1.2.0': [], null: [] });
  });

  it('downloads beside the running desktop runtime but never replaces it', async () => {
    const downloading = harness({ host: 'electron' });
    await downloading.ensure(true);
    expect(downloading.events).toEqual(['download']);

    const starting = harness({ host: 'electron' });
    await expect(starting.ensure()).rejects.toThrow('Lody desktop app is running (PID 42).');
    expect(starting.events).toEqual([]);
  });

  it('leaves a paired encrypted workspace service alone', async () => {
    const { events, ensure } = harness({ paired: true, published: true });
    await expect(ensure()).rejects.toThrow('paired encrypted workspace');
    expect(events).toEqual([]);
  });

  it('accepts losing the start race to another daemon, but no other outcome', async () => {
    const lost = (ownerMode: string) =>
      harness({ published: true, start: { status: 'occupied', runnerPid: 43, ownerMode } });
    await expect(lost('daemon').ensure()).resolves.toBeUndefined();
    await expect(lost('foreground').ensure()).rejects.toThrow('did not start: occupied');
    await expect(
      harness({ start: { status: 'error', runnerPid: 43, message: 'port in use' } }).ensure()
    ).rejects.toThrow('did not start: port in use');
  });
});

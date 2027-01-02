/**
 * The daemon side of the Sorbet mirror: what one read of the machine's store
 * puts into its Flock, and the three moments that read happens.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineId } from '@lody/shared';
import {
  createSorbetStoreMirror,
  SORBET_STORE_MIRROR_INTERVAL_MS,
  startSorbetStoreMirrorLoop,
} from './sorbet-store-mirror';

const openSorbetControl = vi.hoisted(() => vi.fn());
vi.mock('@sorbetai/control', () => ({ openSorbetControl }));

const machineId = 'machine' as MachineId;

function control(overrides: Record<string, unknown> = {}) {
  return {
    credentials: {
      list: vi.fn(async () => [{ providerId: 'anthropic', type: 'oauth' }]),
    },
    providers: {
      listCustom: vi.fn(async () => [
        {
          id: 'gateway',
          name: 'Acme Gateway',
          protocol: 'openai-completions',
          baseUrl: 'https://gateway.example.com/v1',
          models: [{ id: 'meridian', name: 'Meridian', reasoning: true, contextWindow: 200_000 }],
          catalogRefs: ['meridian'],
        },
      ]),
      availableModels: vi.fn(async () => [
        {
          selector: 'gateway/meridian',
          providerId: 'gateway',
          modelId: 'meridian',
          displayName: 'Meridian',
        },
      ]),
    },
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('Sorbet store mirror', () => {
  let dataDirectory: string;

  beforeEach(async () => {
    openSorbetControl.mockReset();
    dataDirectory = await mkdtemp(join(tmpdir(), 'sorbet-mirror-'));
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it('publishes every family from one read and closes the handle', async () => {
    const instance = control();
    openSorbetControl.mockResolvedValueOnce(instance);
    const document = { writeSorbetStoreMirror: vi.fn(async () => true) };

    const mirror = createSorbetStoreMirror({ document, machineId, dataDirectory });
    await expect(mirror()).resolves.toBe(true);

    expect(openSorbetControl).toHaveBeenCalledOnce();
    expect(instance.close).toHaveBeenCalledOnce();
    expect(document.writeSorbetStoreMirror).toHaveBeenCalledWith(machineId, {
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
      providers: [
        {
          id: 'gateway',
          name: 'Acme Gateway',
          protocol: 'openai-completions',
          baseUrl: 'https://gateway.example.com/v1',
          models: [{ id: 'meridian', name: 'Meridian' }],
        },
      ],
      models: [
        {
          selector: 'gateway/meridian',
          providerId: 'gateway',
          modelId: 'meridian',
          displayName: 'Meridian',
        },
      ],
    });
  });

  it("checks Sorbet's own data directory by default and lets control resolve it", async () => {
    const envDirectory = await mkdtemp(join(tmpdir(), 'sorbet-mirror-default-'));
    try {
      vi.stubEnv('SORBET_DATA_DIR', envDirectory);
      openSorbetControl.mockResolvedValueOnce(control());
      const document = { writeSorbetStoreMirror: vi.fn(async () => true) };

      const mirror = createSorbetStoreMirror({ document, machineId });
      await expect(mirror()).resolves.toBe(true);

      expect(openSorbetControl).toHaveBeenCalledWith({ signal: undefined });
    } finally {
      vi.unstubAllEnvs();
      await rm(envDirectory, { recursive: true, force: true });
    }
  });

  it('leaves a machine that never ran Sorbet alone instead of creating its store', async () => {
    const document = { writeSorbetStoreMirror: vi.fn(async () => true) };

    const mirror = createSorbetStoreMirror({
      document,
      machineId,
      dataDirectory: join(dataDirectory, 'never-created'),
    });
    await expect(mirror()).resolves.toBe(false);

    expect(openSorbetControl).not.toHaveBeenCalled();
    expect(document.writeSorbetStoreMirror).not.toHaveBeenCalled();
  });

  it('keeps the last published rows when the store cannot be read', async () => {
    const failure = new Error('store is locked');
    openSorbetControl.mockRejectedValueOnce(failure);
    const document = { writeSorbetStoreMirror: vi.fn(async () => true) };
    const logger = { warn: vi.fn(), debug: vi.fn() };

    const mirror = createSorbetStoreMirror({ document, machineId, dataDirectory, logger });
    await expect(mirror()).resolves.toBe(false);

    expect(document.writeSorbetStoreMirror).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('store is locked'));
  });

  it('runs once at start, again every interval, and stops on demand', async () => {
    vi.useFakeTimers();
    try {
      const document = { writeSorbetStoreMirror: vi.fn(async () => true) };
      openSorbetControl.mockImplementation(async () => control());
      const loop = startSorbetStoreMirrorLoop({
        document,
        machineId,
        dataDirectory,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });

      loop.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(document.writeSorbetStoreMirror).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(SORBET_STORE_MIRROR_INTERVAL_MS);
      expect(document.writeSorbetStoreMirror).toHaveBeenCalledTimes(2);

      loop.stop();
      await vi.advanceTimersByTimeAsync(SORBET_STORE_MIRROR_INTERVAL_MS * 3);
      expect(document.writeSorbetStoreMirror).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one read between callers that ask at the same time', async () => {
    const document = { writeSorbetStoreMirror: vi.fn(async () => true) };
    openSorbetControl.mockImplementation(async () => control());
    const loop = startSorbetStoreMirrorLoop({ document, machineId, dataDirectory });

    await Promise.all([loop.refresh(), loop.refresh(), loop.refresh()]);

    expect(openSorbetControl).toHaveBeenCalledOnce();
    expect(document.writeSorbetStoreMirror).toHaveBeenCalledOnce();
    loop.stop();
  });

  it('queues a trailing refresh when a caller arrives after an in-flight store read has started', async () => {
    let releaseFirstRead!: () => void;
    let markFirstReadStarted!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      markFirstReadStarted = resolve;
    });
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let currentCredentialProvider = 'anthropic-v1';

    openSorbetControl.mockImplementation(async () => {
      const snapshot = currentCredentialProvider;
      if (snapshot === 'anthropic-v1') {
        markFirstReadStarted();
        await firstReadGate;
      }
      return control({
        credentials: {
          list: vi.fn(async () => [{ providerId: snapshot, type: 'oauth' }]),
        },
      });
    });

    const published: Array<string | undefined> = [];
    const document = {
      writeSorbetStoreMirror: vi.fn(
        async (_mid: MachineId, data: { credentials: Array<{ providerId: string }> }) => {
          published.push(data.credentials[0]?.providerId);
          return true;
        }
      ),
    };
    const loop = startSorbetStoreMirrorLoop({ document, machineId, dataDirectory });

    const firstRefresh = loop.refresh();
    await firstReadStarted;

    // Mutate underlying store state while the first read is already in flight, then request refresh().
    currentCredentialProvider = 'openai-v2';
    let trailingSettled = false;
    const trailingRefresh = loop.refresh().then(() => {
      trailingSettled = true;
    });

    releaseFirstRead();
    await firstRefresh;
    await trailingRefresh;

    expect(trailingSettled).toBe(true);
    expect(openSorbetControl).toHaveBeenCalledTimes(2);
    expect(published).toEqual(['anthropic-v1', 'openai-v2']);
    loop.stop();
  });

  it('notifies onClaimableStore only when persisted credentials or custom providers exist', async () => {
    const onClaimableStore = vi.fn();
    const document = { writeSorbetStoreMirror: vi.fn(async () => true) };

    // Empty credentials & providers (even with environment-backed models) must NOT auto-claim.
    openSorbetControl.mockResolvedValueOnce(
      control({
        credentials: { list: vi.fn(async () => []) },
        providers: {
          listCustom: vi.fn(async () => []),
          availableModels: vi.fn(async () => [
            {
              selector: 'anthropic/claude-sonnet-4-5',
              providerId: 'anthropic',
              modelId: 'claude-sonnet-4-5',
              displayName: 'Claude Sonnet 4.5',
            },
          ]),
        },
      })
    );

    const mirror = createSorbetStoreMirror({
      document,
      machineId,
      dataDirectory,
      onClaimableStore,
    });
    await expect(mirror()).resolves.toBe(true);
    expect(onClaimableStore).not.toHaveBeenCalled();

    // Persisted credential triggers claim callback.
    openSorbetControl.mockResolvedValueOnce(
      control({
        providers: {
          listCustom: vi.fn(async () => []),
          availableModels: vi.fn(async () => []),
        },
      })
    );
    await expect(mirror()).resolves.toBe(true);
    expect(onClaimableStore).toHaveBeenCalledTimes(1);

    // Persisted custom provider (without stored credentials, e.g. keyless local gateway) also triggers claim callback.
    openSorbetControl.mockResolvedValueOnce(
      control({
        credentials: { list: vi.fn(async () => []) },
      })
    );
    await expect(mirror()).resolves.toBe(true);
    expect(onClaimableStore).toHaveBeenCalledTimes(2);
  });
});

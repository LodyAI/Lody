import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Flock } from '@loro-dev/flock-wasm';
import { readE2eeDeviceNotes } from '@lody/shared/e2ee-device-notes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMachineDeviceNote } from './machine-device-note';

const machine = '1a'.repeat(32);
const other = '2b'.repeat(32);

describe('machine device note', () => {
  let directory: string;
  let flock: Flock;
  let opens: number;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'device-note-'));
    flock = new Flock();
    opens = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });
  const start = async (deviceId = machine, outcome = 'synced') => {
    const stop = startMachineDeviceNote({
      workspaceId: 'w',
      directory,
      repo: {
        openFlockDoc: async () => {
          opens += 1;
          return { flock: flock as never, syncOnce: async () => ({ outcome }) };
        },
      },
      engineOwned: false,
      deviceId: async () => deviceId,
      ready: async () => undefined,
    });
    await vi.advanceTimersByTimeAsync(0);
    return stop;
  };

  it('names a machine once: later daemon starts do not open the notes, a new identity does', async () => {
    await start();
    expect(readE2eeDeviceNotes(flock).get(machine)?.label).toBeTruthy();
    expect(readFileSync(join(directory, 'device-note'), 'utf8')).toBe(machine);
    await start();
    expect(opens).toBe(1);
    await start(other);
    expect(readE2eeDeviceNotes(flock).has(other)).toBe(true);
  });

  it('gives up after nine failed tries until the next daemon start', async () => {
    await start(machine, 'failed');
    await vi.advanceTimersByTimeAsync(7 * 24 * 3_600_000);
    expect(opens).toBe(9);
    await start();
    expect(readE2eeDeviceNotes(flock).has(machine)).toBe(true);
  });

  it('stops trying when the daemon shuts down', async () => {
    const stop = await start(machine, 'failed');
    stop();
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(opens).toBe(1);
  });
});

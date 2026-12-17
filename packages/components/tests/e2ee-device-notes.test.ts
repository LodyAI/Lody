// @vitest-environment jsdom
import { Flock } from '@loro-dev/flock-wasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readE2eeDeviceNotes } from '@lody/shared/e2ee-device-notes';
import type { E2eeManagementState } from '@lody/platform';
import {
  flushE2eeDeviceNotes,
  rememberE2eeDeviceApproval,
  rememberE2eeFirstApproval,
  startE2eeDeviceNotes,
} from '../src/lib/e2ee-device-notes';

const own = '1a'.repeat(32);
const phone = '2b'.repeat(32);
const ledger = (...deviceIds: string[]) =>
  ({
    devices: deviceIds.map((deviceId) => ({
      key: deviceId,
      deviceId,
      kind: 'personal',
      machineId: null,
      self: deviceId === own,
      mayRevoke: false,
    })),
  }) as unknown as E2eeManagementState;

describe('recording approved devices', () => {
  let flock: Flock;
  let online: boolean;
  let syncs: number;
  beforeEach(() => {
    localStorage.clear();
    flock = new Flock();
    online = true;
    syncs = 0;
  });
  const flush = (state: E2eeManagementState, workspaceId = 'w') =>
    flushE2eeDeviceNotes({
      workspaceId,
      repo: {
        openFlockDoc: async () => ({
          flock: flock as never,
          syncOnce: async () => {
            syncs += 1;
            return { outcome: online ? 'synced' : 'failed' };
          },
        }),
      },
      managementState: async () => state,
      selfLabel: () => 'Chrome · macOS',
    });

  it('keeps an approval note until the ledger has the device and the write reaches the server', async () => {
    rememberE2eeDeviceApproval([{ workspaceId: 'w', deviceId: phone }], 'iPhone 16 Pro · iOS 26.1');
    expect(await flush(ledger(own))).toBe(false);
    expect(readE2eeDeviceNotes(flock).has(phone)).toBe(false);
    online = false;
    expect(await flush(ledger(own, phone))).toBe(false);
    online = true;
    expect(await flush(ledger(own, phone))).toBe(true);
    expect(readE2eeDeviceNotes(flock).get(phone)).toMatchObject({
      label: 'iPhone 16 Pro · iOS 26.1',
      labelBy: 'approver',
      approvedAt: expect.any(Number),
    });
  });

  it('writes a note only into the workspace it was approved for', async () => {
    rememberE2eeDeviceApproval([{ workspaceId: 'other', deviceId: phone }], 'Phone');
    expect(await flush(ledger(own, phone))).toBe(true);
    expect(readE2eeDeviceNotes(flock).has(phone)).toBe(false);
  });

  it('adds an existing device once, without an approval time, then stays silent', async () => {
    expect(await flush(ledger(own))).toBe(true);
    expect(readE2eeDeviceNotes(flock).get(own)).toEqual({
      label: 'Chrome · macOS',
      labelBy: 'device',
    });
    const before = syncs;
    expect(await flush(ledger(own))).toBe(true);
    expect(syncs).toBe(before);
  });

  it('records no approval time for a device that was already in the workspace', async () => {
    rememberE2eeDeviceApproval(
      [
        { workspaceId: 'w', deviceId: phone, admitted: true },
        { workspaceId: 'other', deviceId: phone },
      ],
      'Phone'
    );
    await rememberE2eeFirstApproval(
      { managementState: async () => ledger(own, phone) },
      'w',
      phone
    );
    expect(await flush(ledger(own, phone))).toBe(true);
    expect(readE2eeDeviceNotes(flock).has(phone)).toBe(false);
    await flush(ledger(own, phone), 'other');
    expect(readE2eeDeviceNotes(flock).get(phone)?.approvedAt).toBeDefined();
  });

  it('records the time of the click, not of the ledger read that follows it', async () => {
    const clicked = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(clicked);
    const remembered = rememberE2eeFirstApproval(
      { managementState: async () => ledger(own) },
      'w',
      phone
    );
    now.mockReturnValue(clicked + 60_000);
    await remembered;
    now.mockRestore();
    await flush(ledger(own, phone));
    expect(readE2eeDeviceNotes(flock).get(phone)?.approvedAt).toBe(clicked);
  });
});

describe('background note writer', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());
  const writer = (options: { online?: boolean; role?: 'read' | 'write' } = {}) => {
    const flock = new Flock();
    const state = { online: true, role: 'write', opens: 0, reads: 0, ...options };
    const stop = startE2eeDeviceNotes({
      workspaceId: 'w',
      repo: {
        openFlockDoc: async () => {
          state.opens += 1;
          return {
            flock: flock as never,
            syncOnce: async () => ({ outcome: state.online ? 'synced' : 'failed' }),
          };
        },
      },
      managementState: async () => {
        state.reads += 1;
        return ledger(own, phone);
      },
      selfLabel: () => 'Chrome · macOS',
      mayWrite: () => state.role === 'write',
    });
    return { flock, state, stop };
  };
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('waits 5 s, 15 s, 60 s, then 5 minutes between failed writes, and stops after one succeeds', async () => {
    const { flock, state, stop } = writer({ online: false });
    await pass(0);
    expect(state.opens).toBe(1);
    let expected = 1;
    for (const wait of [5_000, 15_000, 60_000, 300_000, 300_000]) {
      await pass(wait - 1);
      expect(state.opens).toBe(expected);
      await pass(1);
      expect(state.opens).toBe((expected += 1));
    }
    state.online = true;
    await pass(300_000);
    expect(readE2eeDeviceNotes(flock).get(own)?.label).toBe('Chrome · macOS');
    const settled = { ...state };
    await pass(24 * 3_600_000);
    expect(state).toEqual(settled);
    stop();
  });

  it('never opens the notes of a workspace this person can only read, until the role changes', async () => {
    const { flock, state, stop } = writer({ role: 'read' });
    await pass(3_600_000);
    expect(state).toMatchObject({ opens: 0, reads: 0 });
    state.role = 'write';
    await pass(300_000);
    expect(readE2eeDeviceNotes(flock).get(own)?.label).toBe('Chrome · macOS');
    stop();
  });

  it('writes a new approval at once after it has gone quiet, and nothing once the workspace closes', async () => {
    const { flock, state, stop } = writer();
    await pass(0);
    expect(state.opens).toBe(1);
    rememberE2eeDeviceApproval([{ workspaceId: 'w', deviceId: phone }], 'Phone');
    await pass(0);
    expect(readE2eeDeviceNotes(flock).get(phone)?.label).toBe('Phone');
    stop();
    rememberE2eeDeviceApproval([{ workspaceId: 'w', deviceId: '3c'.repeat(32) }], 'Tablet');
    await pass(3_600_000);
    expect(state.opens).toBe(2);
  });
});

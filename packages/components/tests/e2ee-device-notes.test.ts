import { Flock } from '@loro-dev/flock-wasm';
import { beforeEach, describe, expect, it } from 'vitest';
import { readE2eeDeviceNotes } from '@lody/shared/e2ee-device-notes';
import type { E2eeManagementState } from '@lody/platform';
import { flushE2eeDeviceNotes, rememberE2eeDeviceApproval } from '../src/lib/e2ee-device-notes';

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
});

// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import type { E2eeManagementState } from '@lody/platform';
import { dismissE2eeDeviceAlerts, newE2eeDeviceAlerts } from '../src/lib/e2ee-new-device-alert';
import {
  rememberE2eeDeviceApproval,
  rememberE2eeFirstApproval,
} from '../src/lib/e2ee-device-notes';

const id = (n: string) => n.repeat(32);
const device = (deviceId: string, extra: object = {}) => ({
  key: deviceId,
  deviceId,
  kind: 'personal',
  machineId: null,
  self: false,
  mayRevoke: false,
  cryptoUserId: 'me',
  ...extra,
});
const ledger = (...devices: object[]) => devices as E2eeManagementState['devices'];
const me = device(id('1a'), { self: true });

describe('new device alerts', () => {
  beforeEach(() => localStorage.clear());

  it('does not alert for history the first time a workspace is opened', () => {
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me, device(id('2b'))))).toEqual([]);
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me, device(id('2b'))))).toEqual([]);
  });

  it('alerts for a later admission, own or another member, until dismissed', () => {
    newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me));
    const next = ledger(me, device(id('2b')), device(id('3c'), { cryptoUserId: 'other' }));
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', next)).toEqual([
      { deviceId: id('2b'), own: true },
      { deviceId: id('3c'), own: false },
    ]);
    dismissE2eeDeviceAlerts(localStorage, 'a', 'w', [id('2b'), id('3c')]);
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', next)).toEqual([]);
  });

  it('never alerts for a device this client approved itself', () => {
    newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me));
    rememberE2eeDeviceApproval([{ workspaceId: 'w', deviceId: id('2b') }], 'Phone');
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me, device(id('2b'))))).toEqual([]);
  });

  it('never alerts for a device approved through a slow ledger read', async () => {
    newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me));
    const pending = rememberE2eeFirstApproval(
      { managementState: () => new Promise(() => undefined) },
      'w',
      id('2b')
    );
    void pending;
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me, device(id('2b'))))).toEqual([]);
  });

  it('does not suppress alerts when storage is unavailable, unreadable, or unwritable', () => {
    const next = ledger(me, device(id('2b')), device(id('3c'), { cryptoUserId: 'other' }));
    const expected = [
      { deviceId: id('2b'), own: true },
      { deviceId: id('3c'), own: false },
    ];
    expect(newE2eeDeviceAlerts(null, 'a', 'w', next)).toEqual(expected);

    const throwingRead = {
      getItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    } as unknown as Storage;
    expect(newE2eeDeviceAlerts(throwingRead, 'a', 'w', next)).toEqual(expected);

    const throwingWrite = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    } as unknown as Storage;
    expect(newE2eeDeviceAlerts(throwingWrite, 'a', 'w', next)).toEqual(expected);
  });
});

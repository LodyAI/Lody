// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it } from 'vitest';
import type { E2eeManagementState } from '@lody/platform';
import { E2eeNewDeviceNotice } from '../src/components/e2ee-new-device-notice';
import { dismissE2eeDeviceAlerts, newE2eeDeviceAlerts } from '../src/lib/e2ee-new-device-alert';
import {
  rememberE2eeDeviceApproval,
  rememberE2eeFirstApproval,
} from '../src/lib/e2ee-device-notes';
import { createTestI18n, withTestI18n } from './test-i18n';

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
    const next = ledger(
      me,
      device(id('2b')),
      device(id('3c'), { cryptoUserId: 'other', mayRevoke: true })
    );
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', next)).toEqual([
      { deviceId: id('2b'), own: true },
      { deviceId: id('3c'), own: false },
    ]);
    dismissE2eeDeviceAlerts(localStorage, 'a', 'w', [id('2b'), id('3c')]);
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', next)).toEqual([]);
  });

  it("alerts for another member's device only when this viewer can act on it", () => {
    newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me));
    // A member who cannot remove the device has nothing to confirm or review.
    const next = ledger(me, device(id('3c'), { cryptoUserId: 'other' }));
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', next)).toEqual([]);
    // Seen while it could not be acted on, it stays quiet after this viewer is promoted.
    const promoted = ledger(me, device(id('3c'), { cryptoUserId: 'other', mayRevoke: true }));
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', promoted)).toEqual([]);
    const later = ledger(
      me,
      device(id('3c'), { cryptoUserId: 'other', mayRevoke: true }),
      device(id('4d'), { cryptoUserId: 'other', mayRevoke: true })
    );
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', later)).toEqual([
      { deviceId: id('4d'), own: false },
    ]);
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
    const next = ledger(
      me,
      device(id('2b')),
      device(id('3c'), { cryptoUserId: 'other', mayRevoke: true })
    );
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

describe('new device notice', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  });

  it("sums up a burst of other members' devices for an admin in one notice, naming the members", async () => {
    // The admin's own device was seen first; three devices of two members arrive later.
    newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me));
    const other = (n: string, user: string) =>
      device(id(n), { cryptoUserId: user, mayRevoke: true });
    let devices = ledger(me, other('2b', 'alex'), other('3c', 'alex'), other('4d', 'bo'));
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const i18n = createTestI18n({ keyLabels: true, exposeValues: true });
    await act(async () =>
      root.render(
        withTestI18n(
          <E2eeNewDeviceNotice
            workspaceId="w"
            accountId="a"
            runtime={{ managementState: async () => ({ devices }) as E2eeManagementState }}
            memberProfiles={async () => ({
              workspaceId: 'w',
              profiles: [
                { cryptoUserId: 'alex', name: 'Alex Chen', image: null },
                { cryptoUserId: 'bo', name: 'Bo Li', image: null },
              ],
            })}
            onReview={() => undefined}
          />,
          i18n
        )
      )
    );
    const notices = container.querySelectorAll('[data-testid="e2ee-new-device-notice"]');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.textContent).toContain('e2ee.newDevice.titleOtherMany {"count":3}');
    expect(notices[0]!.textContent).toContain('Alex Chen');
    expect(notices[0]!.textContent).toContain('Bo Li');
    expect(notices[0]!.textContent).not.toContain('e2ee.newDevice.ack"');
    // One acknowledgement covers the whole burst.
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="e2ee-new-device-notice-ok"]')!
        .click()
    );
    expect(container.querySelector('[data-testid="e2ee-new-device-notice"]')).toBeNull();
    devices = ledger(me, other('2b', 'alex'), other('3c', 'alex'), other('4d', 'bo'));
    expect(newE2eeDeviceAlerts(localStorage, 'a', 'w', devices)).toEqual([]);
    await act(async () => root.unmount());
    container.remove();
  });
  it("counts members whose names are unknown and shows own devices before other members' ones", async () => {
    newE2eeDeviceAlerts(localStorage, 'a', 'w', ledger(me));
    const other = (n: string, user: string) =>
      device(id(n), { cryptoUserId: user, mayRevoke: true });
    const devices = ledger(
      me,
      device(id('2b')),
      other('3c', 'alex'),
      other('4d', 'bo'),
      other('5e', 'cy'),
      other('6f', 'new-member')
    );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const i18n = createTestI18n({ keyLabels: true, exposeValues: true });
    await act(async () =>
      root.render(
        withTestI18n(
          <E2eeNewDeviceNotice
            workspaceId="w"
            accountId="a"
            runtime={{ managementState: async () => ({ devices }) as E2eeManagementState }}
            memberProfiles={async () => ({
              workspaceId: 'w',
              profiles: [
                { cryptoUserId: 'alex', name: 'Alex Chen', image: null },
                { cryptoUserId: 'bo', name: 'Bo Li', image: null },
                { cryptoUserId: 'cy', name: 'Cy Wu', image: null },
              ],
            })}
            onReview={() => undefined}
          />,
          i18n
        )
      )
    );
    const notice = () => container.querySelector('[data-testid="e2ee-new-device-notice"]');
    // The viewer's own device comes first, answered with "That's me".
    expect(notice()!.textContent).toContain('e2ee.newDevice.titleOwn');
    expect(notice()!.textContent).toContain('e2ee.newDevice.ack');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="e2ee-new-device-notice-ok"]')!
        .click()
    );
    for (let tick = 0; tick < 3; tick++) await act(async () => {});
    // Then one line for four members: two named, the rest (including the unnamed one) counted.
    expect(notice()!.textContent).toContain('e2ee.newDevice.titleOtherMany {"count":4}');
    expect(notice()!.textContent).toContain('Alex Chen');
    expect(notice()!.textContent).toContain('Bo Li');
    expect(notice()!.textContent).toContain('e2ee.newDevice.moreMembers {"count":2}');
    expect(notice()!.textContent).toContain('e2ee.newDevice.ackOther');
    await act(async () => root.unmount());
    container.remove();
  });
});

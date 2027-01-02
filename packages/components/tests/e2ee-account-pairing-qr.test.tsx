// @vitest-environment jsdom
import { createStore, Provider } from 'jotai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Toast } from '@lody/ui';
import {
  currentWorkspaceSlugAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsEncryptionSectionAtom,
} from '../src/atoms';
import { runtimeAtom } from '../src/atoms/runtime';
import { E2eeAutomaticPairingPage } from '../src/components/pages/e2ee-automatic-pairing';
import { E2eeAutomaticPairingInbox } from '../src/components/pages/e2ee-automatic-pairing-inbox';
import { E2eeAddDeviceCard } from '../src/components/pages/e2ee-add-device-card';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { toastManager } from '../src/lib/toast';
import { pairingDeviceName } from '../src/providers/e2ee-pairing-device';
import {
  CODE,
  OLD_CODE,
  TYPO,
  NOW,
  shownPairingCode,
  typeInto,
} from './e2ee-account-pairing-test-helpers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));
// The QR drawing and camera are presentation; the payload is asserted directly.
const qr = vi.hoisted(() => ({
  payloads: [] as string[],
  /** The open camera's decode callback; tests deliver a scanned text through it. */
  scan: null as ((text: string) => void) | null,
}));
vi.mock('../src/components/pages/e2ee-ledger-verification', () => ({
  LedgerQrCode: (props: { payload: string }) => {
    qr.payloads.push(props.payload);
    return null;
  },
  useQrCamera: (active: boolean, onCode: (text: string) => void) => {
    if (active) qr.scan = onCode;
    return { video: { current: null }, state: active ? 'scanning' : 'idle' };
  },
}));

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  qr.payloads = [];
  qr.scan = null;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  try {
    await act(async () => root.unmount());
    container.remove();
  } finally {
    vi.useRealTimers();
  }
});
const text = () => container.textContent ?? '';
const button = (label: string) => {
  const found = [...container.querySelectorAll('button')].find((value) =>
    // A row's button has only an arrow of its own, and is named by the row.
    (
      document.getElementById(value.getAttribute('aria-labelledby') ?? '')?.textContent ??
      value.textContent ??
      ''
    ).startsWith(label)
  );
  if (!found) throw new Error(`missing ${label}`);
  return found;
};
const click = async (label: string) => act(async () => button(label).click());
const tick = async (ms = 3000) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
  });

describe('a browser, which may be shared', () => {
  const press = async (testId: string) =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click()
    );
  const waiting = {
    id: 'a1'.repeat(16),
    phase: 'waiting',
    workspaceId: 'w1',
    workspaceName: 'Alpha',
    deviceName: 'Web',
    pairingString: CODE,
    expiresAt: NOW + 600_000,
  };

  it('says whose it is before it requests anything', async () => {
    let announced = 0;
    const runtime = {
      requirePersonalComputer: true,
      automaticPairingState: async () => null,
      startAutomaticPairing: async () => {
        announced += 1;
        return waiting;
      },
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {}}
          onBack={() => {}}
        />
      )
    );
    await tick();
    expect(announced).toBe(0);
    expect(text()).not.toContain(CODE);
    await press('e2ee-browser-consent-confirm');
    expect(announced).toBe(1);
    expect(await shownPairingCode()).toBe(CODE);
  });

  it('opens the person’s recovery in its own window, and only one that let it in ends the request', async () => {
    const opened: string[] = [];
    const cancelled: string[] = [];
    let letsIn = false;
    const joined: Array<'chat' | 'devices' | undefined> = [];
    const runtime = {
      openBrowserRecovery: async (id: string) => {
        opened.push(id);
        return letsIn;
      },
      automaticPairingState: async () => waiting,
      cancelAutomaticPairing: async (id: string) => {
        cancelled.push(id);
      },
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={(restored) => {
            joined.push(restored);
          }}
          onBack={() => {}}
          lostAccess={{ workspaceName: 'Alpha', accountRole: 'member', onRemoved: () => {} }}
        />
      )
    );
    await press('e2ee-browser-consent-confirm');
    await press('e2ee-lost-access-entry');
    expect(opened).toEqual([]);
    await click('e2ee.away.ask.recovery');
    // Closed without a result, so another device may still answer.
    expect(opened).toEqual(['w1']);
    expect(joined).toEqual([]);
    expect(cancelled).toEqual([]);
    letsIn = true;
    await click('e2ee.away.ask.recovery');
    expect(joined).toEqual(['chat']);
    expect(cancelled).toEqual(['w1']);
    expect(text()).toContain('e2ee.away.running.title');
  });
});

describe('instant QR join and form-factor pairing', () => {
  const flush = async () => {
    for (let turn = 0; turn < 6; turn++) await act(async () => {});
  };
  const withCamera = () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({}) },
    });
    return () => {
      if (original) Object.defineProperty(navigator, 'mediaDevices', original);
      else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    };
  };
  const review = {
    id: 'request',
    workspaceId: 'w1',
    workspaceName: 'Synthetic team',
    deviceName: 'Desk',
    expiresAt: NOW + 600_000,
    phase: 'waiting' as const,
  };
  /** The same request once the host verified it under the entered code. */
  const verifiedReview = {
    ...review,
    requestId: 'native-request',
    requestedAt: NOW,
    workspaces: [{ workspaceId: 'w1', name: 'Synthetic team' }],
  };
  const enterCode = (value: string) =>
    typeInto(document.querySelector('[data-testid="e2ee-approval-code"]')!, value);
  const press = async (testId: string) =>
    act(async () =>
      document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click()
    );
  /** The keys got to every workspace that was allowed. */
  const admitted = (ids: readonly string[] = []) => ({
    workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' as const })),
  });

  it('presents a request in a visible but unfocused window, and at once when a hidden window is shown again', async () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    let visibility: DocumentVisibilityState = 'hidden';
    const visible = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => visibility);
    const runtime = {
      pendingAutomaticPairing: async () => [review],
      approveAutomaticPairing: async (_id: string, ids: readonly string[] = []) => ({
        workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' as const })),
      }),
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    const codeInput = () => document.querySelector('[data-testid="e2ee-approval-code"]');
    try {
      await act(async () => root.render(<E2eeAutomaticPairingInbox runtime={runtime} />));
      await flush();
      expect(codeInput()).toBeNull();
      visibility = 'visible';
      // No poll interval elapses: the visibility change alone presents the request.
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      await flush();
      expect(codeInput()).not.toBeNull();
    } finally {
      focus.mockRestore();
      visible.mockRestore();
    }
  });

  it('on a computer asks only for the new device code, with no QR code of its own', async () => {
    let offers = 0;
    const checked: [string, string][] = [];
    const approved: [string, readonly string[] | undefined][] = [];
    const runtime = {
      pendingAutomaticPairing: async () =>
        approved.length ? [] : checked.length ? [verifiedReview] : [review],
      verifyAutomaticPairingCode: async (id: string, code: string) => {
        checked.push([id, code]);
        return verifiedReview;
      },
      approveAutomaticPairing: async (id: string, ids?: readonly string[]) => {
        approved.push([id, ids]);
        return admitted(ids);
      },
      declineAutomaticPairing: async () => {},
      // “Add a phone” keeps this offer; a computer's request never starts one.
      accountPairingCode: async () => {
        offers += 1;
        return { pairingString: CODE, expiresAt: NOW + 600_000 };
      },
      inspectAccountPairing: async () => null,
      approveAccountPairing: async () => ({ workspaces: [] }),
      declineAccountPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <ForceDesktopLayoutProvider>
          <E2eeAutomaticPairingInbox runtime={runtime} />
        </ForceDesktopLayoutProvider>
      )
    );
    await flush();
    expect(document.querySelector('[data-testid="e2ee-approval-scan-start"]')).toBeNull();
    // Nothing can be approved before the new device's code is checked.
    expect(document.querySelector('[data-testid="e2ee-approval-authorize"]')).toBeNull();
    await enterCode(CODE);
    await flush();
    expect(checked).toEqual([['request', CODE]]);
    await press('e2ee-approval-authorize');
    await flush();
    expect(approved).toEqual([['request', ['w1']]]);
    expect(offers).toBe(0);
    expect(qr.payloads).toEqual([]);
  });

  it('refuses a malformed code locally and names a code from another request, signing nothing', async () => {
    const checked: string[] = [];
    const runtime = {
      pendingAutomaticPairing: async () => [review],
      verifyAutomaticPairingCode: async (_id: string, code: string) => {
        checked.push(code);
        throw Object.assign(new Error('e2ee_pairing-code-mismatch'), {
          code: 'pairing-code-mismatch',
        });
      },
      approveAutomaticPairing: async () => {
        throw new Error('nothing may be signed');
      },
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () => root.render(<E2eeAutomaticPairingInbox runtime={runtime} />));
    await flush();
    await enterCode(TYPO);
    await flush();
    // A checksum error never reaches the host.
    expect(checked).toEqual([]);
    expect(document.body.textContent).toContain('e2ee.accountPair.code.checksum');
    await enterCode(CODE);
    await flush();
    expect(checked).toEqual([CODE]);
    expect(document.body.textContent).toContain('e2ee.letIn.noRequest.computer');
    // The field stays editable: a mistyped request is not ended.
    const field = document.querySelector('[data-testid="e2ee-approval-code"]') as HTMLInputElement;
    expect(field.disabled || field.readOnly).toBe(false);
    expect(document.querySelector('[data-testid="e2ee-approval-authorize"]')).toBeNull();
  });

  it.each(['w4', 'w2'])('counts and grants only the ticked workspaces with %s open', async (id) => {
    const store = createStore();
    store.set(currentWorkspaceSlugAtom, 'current');
    store.set(runtimeAtom, { workspaceId: id, workspaceSlug: 'current' } as never);
    const approved: [string, readonly string[] | undefined][] = [];
    let rows = [
      {
        ...verifiedReview,
        workspaces: [
          { workspaceId: 'w1', name: 'Synthetic team' },
          { workspaceId: 'w2', name: 'Beta' },
          { workspaceId: 'w3', name: 'Gamma' },
          { workspaceId: 'w4', name: 'Delta' },
        ],
        unavailable: [{ workspaceId: 'w5', name: 'Unavailable' }],
      },
    ];
    const runtime = {
      pendingAutomaticPairing: async () => rows,
      approveAutomaticPairing: async (id: string, ids?: readonly string[]) => {
        approved.push([id, ids]);
        rows = [];
        return admitted(ids);
      },
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    const box = (id: string) => document.querySelector<HTMLElement>(`[data-workspace-id="${id}"]`)!;
    const authorize = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="e2ee-approval-authorize"]')!;
    const count = () => document.querySelector('[role="group"] [role="status"]')?.textContent;
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Toast.Provider manager={toastManager} timeout={0} />
          <ForceDesktopLayoutProvider>
            <E2eeAutomaticPairingInbox runtime={runtime} />
          </ForceDesktopLayoutProvider>
        </Provider>
      )
    );
    await flush();
    expect(count()).toBe('e2ee.letIn.selected {"count":4,"total":4}');
    for (const id of ['w2', 'w3', 'w4']) expect(box(id).getAttribute('aria-checked')).toBe('true');
    // The workspace the new device opened is a fixed row, not a checkbox that cannot change.
    expect(document.querySelector('[data-workspace-id="w1"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="e2ee-approval-workspaces"]')?.textContent
    ).toContain('Synthetic teame2ee.letIn.included');
    await act(async () => box('w2').click());
    expect(box('w2').getAttribute('aria-checked')).toBe('false');
    expect(count()).toBe('e2ee.letIn.selected {"count":3,"total":4}');
    await act(async () => authorize().click());
    await flush();
    expect(approved).toEqual([['request', ['w1', 'w3', 'w4']]]);
    const named = id === 'w4' ? 'Delta' : 'Synthetic team';
    expect(document.body.textContent).toContain(
      JSON.stringify({
        name: 'Desk',
        workspaces: `${named} (sidebar.filter.tooltipMore {"count":2})`,
      })
    );
    const remove = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'common.remove'
    );
    if (id === 'w2') {
      expect(remove).toBeUndefined();
    } else {
      await act(async () => remove!.click());
      expect(store.get(settingsDialogOpenAtom)).toBe(true);
      expect(store.get(settingsActiveTabAtom)).toBe('encryption');
      expect(store.get(settingsEncryptionSectionAtom)).toBe('devices');
    }
  });

  it('keeps the required workspace and edited grant visible when a long list is folded', async () => {
    const approved: (readonly string[] | undefined)[] = [];
    const workspaces = Array.from({ length: 13 }, (_, i) => ({
      workspaceId: `extra-${i}`,
      name: `Archive ${i}`,
    })).concat(verifiedReview.workspaces);
    const runtime = {
      pendingAutomaticPairing: async () => [{ ...verifiedReview, workspaces }],
      approveAutomaticPairing: async (_id: string, ids?: readonly string[]) => {
        approved.push(ids);
        return admitted(ids);
      },
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () => root.render(<E2eeAutomaticPairingInbox runtime={runtime} />));
    await flush();
    const edit = () => press('e2ee-approval-edit-workspaces');
    const last = () => document.querySelector<HTMLButtonElement>('[data-workspace-id="extra-12"]');
    const scope = document.querySelector('[role="group"]')!;
    const allow = document.querySelector('[data-testid="e2ee-approval-authorize"]')!;
    const warning = scope.getAttribute('aria-describedby')!;
    expect(document.getElementById(warning)?.textContent).toBe('e2ee.letIn.access');
    expect(allow.getAttribute('aria-describedby')?.split(' ')).toContain(warning);
    expect(scope.textContent).toContain('Synthetic teame2ee.letIn.included');
    expect(scope.textContent).toContain('e2ee.letIn.selected {"count":14,"total":14}');
    // The list is closed, so the button itself says how many it lets the device into.
    expect(allow.textContent).toBe('e2ee.letIn.allowSeveral {"count":14}');
    expect(last()).toBeNull();
    await edit();
    expect(scope.querySelector('li')?.textContent).toBe('Synthetic teame2ee.letIn.included');
    expect(scope.querySelectorAll('[role="checkbox"]')).toHaveLength(13);
    await act(async () => last()!.click());
    expect(allow.textContent).toBe('e2ee.letIn.allowSeveral {"count":13}');
    await edit();
    expect(last()).toBeNull();
    expect(scope.textContent).toContain('Synthetic teame2ee.letIn.included');
    expect(scope.textContent).toContain('e2ee.letIn.selected {"count":13,"total":14}');
    expect(approved).toEqual([]);
    await press('e2ee-approval-authorize');
    await flush();
    expect(approved).toEqual([
      workspaces.map((item) => item.workspaceId).filter((id) => id !== 'extra-12'),
    ]);
  });

  it('names a single workspace without checkboxes and approves exactly that one', async () => {
    const approved: (readonly string[] | undefined)[] = [];
    const runtime = {
      pendingAutomaticPairing: async () => [verifiedReview],
      approveAutomaticPairing: async (_id: string, ids?: readonly string[]) => {
        approved.push(ids);
        return admitted(ids);
      },
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () => root.render(<E2eeAutomaticPairingInbox runtime={runtime} />));
    await flush();
    expect(document.querySelector('[data-testid="e2ee-approval-workspaces"]')?.textContent).toBe(
      'Synthetic team'
    );
    expect(document.querySelector('[role="checkbox"]')).toBeNull();
    await press('e2ee-approval-authorize');
    await flush();
    expect(approved).toEqual([['w1']]);
  });

  it.each([
    [{ electron: true, nativeShell: false, ios: false, handheld: false }, 'Lody desktop'],
    [{ electron: false, nativeShell: true, ios: true, handheld: true }, 'Lody iOS'],
    [{ electron: false, nativeShell: true, ios: false, handheld: true }, 'Lody Android'],
    [{ electron: false, nativeShell: false, ios: false, handheld: false }, 'Lody Web'],
    [{ electron: false, nativeShell: false, ios: false, handheld: true }, 'Lody mobile web'],
  ] as const)('names a requester on %o as %s', (environment, name) => {
    expect(pairingDeviceName(environment)).toBe(name);
  });

  it('lets a phone or a computer in from the Add device card, only on a device that can', async () => {
    const host = (
      runtime: Partial<E2eeWorkspaceRuntime>,
      opens = [{ workspaceId: 'w1', name: 'Alpha' }]
    ) =>
      act(async () =>
        root.render(
          <E2eeAutomaticPairingInbox runtime={runtime as E2eeWorkspaceRuntime} opens={opens}>
            <E2eeAddDeviceCard />
          </E2eeAutomaticPairingInbox>
        )
      );
    const runtime = {
      accountPairingCode: async () => ({ pairingString: CODE, expiresAt: NOW + 600_000 }),
      inspectAccountPairing: async () => null,
      approveAccountPairing: async () => ({ workspaces: [] }),
      declineAccountPairing: async () => {},
    };
    await host(runtime);
    await press('e2ee-add-computer');
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).not.toBeNull();
    await press('e2ee-add-phone');
    await press('e2ee-add-phone-has-lody');
    await flush();
    expect(qr.payloads.at(-1)).toBe(`lody://pair/${CODE.replace(/-/g, '')}`);
    // A device that opens no encrypted workspace lets nothing in, nor does a host that cannot.
    await host(runtime, []);
    expect(document.querySelector('[data-testid="e2ee-add-device"]')).toBeNull();
    await host({});
    expect(document.querySelector('[data-testid="e2ee-add-device"]')).toBeNull();
  });

  it('on a phone answers a wrong code with the camera still on, and checks the right one', async () => {
    const restoreCamera = withCamera();
    const scanned = `lody://pair/${CODE.replace(/-/g, '')}`;
    const checked: [string, string][] = [];
    const runtime = {
      pendingAutomaticPairing: async () => [review],
      verifyAutomaticPairingCode: async (id: string, code: string) => {
        checked.push([id, code]);
        if (code === scanned) return verifiedReview;
        throw Object.assign(new Error('e2ee_pairing-code-mismatch'), {
          code: 'pairing-code-mismatch',
        });
      },
      approveAutomaticPairing: async (_id: string, ids: readonly string[] = []) => ({
        workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' as const })),
      }),
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    const camera = () => document.querySelector('[data-testid="e2ee-approval-scan"] video');
    const scan = async (value: string) => {
      await act(async () => qr.scan!(value));
      await flush();
    };
    try {
      await act(async () =>
        root.render(
          <ForceMobileLayoutProvider force>
            <E2eeAutomaticPairingInbox runtime={runtime} />
          </ForceMobileLayoutProvider>
        )
      );
      await flush();
      // The camera opens only when the person asks for it, and leaves on Back.
      expect(qr.scan).toBeNull();
      await press('e2ee-approval-scan-start');
      expect(camera()).not.toBeNull();
      await act(async () =>
        [...document.querySelectorAll('button')]
          .find((element) => element.textContent === 'common.back')!
          .click()
      );
      expect(camera()).toBeNull();
      await press('e2ee-approval-scan-start');
      await scan('https://example.invalid/not-a-pairing-code');
      expect(checked).toEqual([]);
      expect(document.body.textContent).toContain('e2ee.letIn.notLody.computer');
      expect(camera()).not.toBeNull();
      // The camera reads the same code many times a second; it is checked once.
      await scan(OLD_CODE);
      await scan(OLD_CODE);
      expect(checked).toEqual([['request', OLD_CODE]]);
      expect(document.body.textContent).toContain('e2ee.letIn.noRequest.computer');
      expect(camera()).not.toBeNull();
      await scan(scanned);
      // Scanning is entering the shown code: the host still verifies the request under it.
      expect(checked).toHaveLength(2);
      expect(document.querySelector('[data-testid="e2ee-approval-authorize"]')).not.toBeNull();
    } finally {
      restoreCamera();
    }
  });

  it('on a computer starts with typing and can scan the new computer’s code instead', async () => {
    const restoreCamera = withCamera();
    const scanned = `lody://pair/${CODE.replace(/-/g, '')}`;
    const checked: [string, string][] = [];
    const approved: string[] = [];
    const runtime = {
      pendingAutomaticPairing: async () => [review],
      verifyAutomaticPairingCode: async (id: string, code: string) => {
        checked.push([id, code]);
        return verifiedReview;
      },
      approveAutomaticPairing: async (id: string, ids?: readonly string[]) => {
        approved.push(id);
        return admitted(ids);
      },
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    const find = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);
    try {
      await act(async () =>
        root.render(
          <ForceDesktopLayoutProvider>
            <E2eeAutomaticPairingInbox runtime={runtime} />
          </ForceDesktopLayoutProvider>
        )
      );
      await flush();
      // It opened by itself, so neither the camera nor the focus is taken.
      expect(qr.scan).toBeNull();
      expect(find('e2ee-approval-code')).not.toBeNull();
      expect(document.activeElement).not.toBe(find('e2ee-approval-code'));
      await press('e2ee-approval-scan-start');
      expect(find('e2ee-approval-scan')).not.toBeNull();
      expect(document.body.textContent).toContain('e2ee.letIn.neverScan');
      await press('e2ee-approval-type');
      expect(find('e2ee-approval-scan')).toBeNull();
      expect(find('e2ee-approval-code')).not.toBeNull();
      await press('e2ee-approval-scan-start');
      await act(async () => qr.scan!(scanned));
      await flush();
      expect(checked).toEqual([['request', scanned]]);
      // Scanning signs nothing.
      expect(approved).toEqual([]);
      await press('e2ee-approval-authorize');
      await flush();
      expect(approved).toEqual(['request']);
    } finally {
      restoreCamera();
    }
  });

  it.each(['phone', 'computer'] as const)(
    'on a new %s says which other device to open, and who shows the code',
    async (form) => {
      const Layout = form === 'phone' ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
      let phase: 'preparing' | 'waiting' = 'preparing';
      const requested: unknown[] = [];
      const runtime = {
        automaticPairingState: async () => ({
          id: 'request',
          workspaceId: 'w1',
          workspaceName: 'Alpha',
          deviceName: 'Desk',
          pairingString: phase === 'waiting' ? CODE : null,
          expiresAt: NOW + 300_000,
          phase,
        }),
        requestAccountPairing: async (input: unknown) => {
          requested.push(input);
          return {};
        },
        accountPairingRequest: async () => null,
      } as unknown as E2eeWorkspaceRuntime;
      const step = () => container.querySelector('[data-testid="e2ee-open-here"]')!.textContent;
      const shows = (testId: string) =>
        container.querySelector(`[data-testid="${testId}"]`) !== null;
      await act(async () =>
        root.render(
          <Layout force>
            <E2eeAutomaticPairingPage
              runtime={runtime}
              workspaceId="w1"
              onJoined={() => {}}
              onBack={() => {}}
            />
          </Layout>
        )
      );
      await flush();
      expect(step()).toContain(`e2ee.openHere.start.title.${form}`);
      expect(step()).not.toContain(CODE);
      phase = 'waiting';
      await tick(2000);
      await flush();
      if (form === 'phone') {
        // The other screen has the code. Another one here would only be in the way.
        expect(step()).not.toContain(CODE);
        expect(shows('e2ee-auto-pair-qr')).toBe(false);
        expect(qr.payloads).toEqual([]);
        // The camera starts when the person asks for it, and nothing is requested before.
        expect(qr.scan).toBeNull();
        await press('e2ee-scan-join');
        expect(qr.scan).not.toBeNull();
      } else {
        expect(qr.payloads.at(-1)).toBe(`lody://pair/${CODE.replace(/-/g, '')}`);
        // Its camera points at the person, so it never offers to scan.
        expect(shows('e2ee-scan-join')).toBe(false);
        expect(qr.scan).toBeNull();
      }
      expect(requested).toEqual([]);
    }
  );

  it('names a refused request instead of reporting a connection problem', async () => {
    let failure: unknown = Object.assign(new Error('rejected'), {
      data: { code: 'e2ee_invalid-input' },
    });
    const runtime = {
      automaticPairingState: async () => {
        throw failure;
      },
      startAutomaticPairing: async () => {
        throw failure;
      },
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {}}
          onBack={() => {}}
        />
      )
    );
    await flush();
    expect(text()).toContain('e2ee.accountPair.error.failed');
    expect(text()).not.toContain('e2ee.auto.connectionRetry');
    failure = new TypeError('Failed to fetch');
    await tick(2000);
    await flush();
    expect(text()).toContain('e2ee.auto.connectionRetry');
  });
});

describe('pairing hardening', () => {
  const flush = async () => {
    for (let turn = 0; turn < 6; turn++) await act(async () => {});
  };
  const review = {
    id: 'request',
    requestId: 'native-request',
    workspaceId: 'w1',
    workspaceName: 'Synthetic team',
    deviceName: 'Phone',
    expiresAt: NOW + 600_000,
    phase: 'waiting' as const,
  };

  it('presents a waiting review and coalesces in-flight subscription wakeups', async () => {
    let listener: (() => void) | undefined;
    let calls = 0;
    let firstGate!: (rows: typeof waitingRows) => void;
    const waitingRows = [
      {
        id: 'request-live',
        requestId: 'native-live',
        workspaceId: 'w1',
        workspaceName: 'Alpha',
        deviceName: 'Phone',
        expiresAt: NOW + 600_000,
        phase: 'waiting' as const,
      },
    ];
    const runtime = {
      accountPairingCode: async () => ({ pairingString: CODE, expiresAt: NOW + 600_000 }),
      inspectAccountPairing: async () => null,
      approveAccountPairing: async () => ({ workspaces: [] }),
      subscribeAutomaticPairing: (cb: () => void) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      pendingAutomaticPairing: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<typeof waitingRows>((resolve) => {
            firstGate = resolve;
          });
        }
        return Promise.resolve(waitingRows);
      },
      approveAutomaticPairing: async (_id: string, ids: readonly string[] = []) => ({
        workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' as const })),
      }),
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingInbox runtime={runtime}>
          <div />
        </E2eeAutomaticPairingInbox>
      )
    );
    expect(calls).toBe(1);
    // A WebSocket wakeup arrives while the initial read is still in flight.
    listener!();
    await act(async () => firstGate([]));
    await flush();
    // Coalesced immediately without waiting for the 2s interval.
    expect(calls).toBe(2);
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).not.toBeNull();
    await act(async () => listener!());
    await flush();
    expect(calls).toBe(3);
  });

  it('offers to ask for the keys again after 15 s, and Back leaves the request waiting', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(NOW);
    let retried = 0;
    let backed = 0;
    let cancelled = 0;
    const runtime = {
      automaticPairingState: async () => ({
        id: 'sync-stall',
        workspaceId: 'w1',
        workspaceName: 'Alpha',
        deviceName: 'Phone',
        pairingString: CODE,
        phase: 'syncing' as const,
        expiresAt: NOW + 600_000,
      }),
      startAutomaticPairing: async () => {
        throw new Error('unexpected');
      },
      cancelAutomaticPairing: async () => {
        cancelled += 1;
      },
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {}}
          onBack={() => {
            backed += 1;
          }}
          onRetryKeys={() => {
            retried += 1;
          }}
          lostAccess={{
            workspaceName: 'Alpha',
            accountRole: 'member',
            onRemoved: () => {},
            onBackToWorkspaces: () => {},
          }}
        />
      )
    );
    await flush();
    const find = (testId: string) =>
      container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    expect(find('e2ee-lost-access-entry')).toBeNull();
    // What keeps the keys coming is said from the start, not once it takes long.
    expect(text()).toContain('e2ee.openHere.keys.title');
    expect(find('e2ee-sync-timeout')).toBeNull();
    expect(find('e2ee-keys-again')).toBeNull();
    await tick(15_000);
    await flush();
    expect(find('e2ee-sync-timeout')).not.toBeNull();
    await act(async () => find('e2ee-keys-again')!.click());
    expect(retried).toBe(1);
    expect(find('e2ee-sync-timeout')).toBeNull();
    await tick(15_000);
    await flush();
    expect(find('e2ee-keys-again')).not.toBeNull();
    // Keys that never come are no dead end, and looking around gives nothing up.
    await act(async () => find('e2ee-lost-access-entry')!.click());
    expect(find('e2ee-lost-access-ask')).not.toBeNull();
    await act(async () => find('e2ee-pairing-back')!.click());
    expect(find('e2ee-keys-on-the-way')).not.toBeNull();
    expect(backed).toBe(0);
    await act(async () => find('e2ee-pairing-back')!.click());
    expect(backed).toBe(1);
    expect(cancelled).toBe(0);
  });

  it('approver discovers an announced request by polling even when subscribeAutomaticPairing stays quiet', async () => {
    let submitted = false;
    let unsubscribed = false;
    const runtime = {
      subscribeAutomaticPairing: () => () => {
        unsubscribed = true;
      },
      pendingAutomaticPairing: async () => (submitted ? [review] : []),
      approveAutomaticPairing: async (_id: string, ids: readonly string[] = []) => ({
        workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' as const })),
      }),
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingInbox runtime={runtime}>
          <div>host</div>
        </E2eeAutomaticPairingInbox>
      )
    );
    await flush();
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).toBeNull();
    submitted = true;
    await tick(2_000);
    await flush();
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).not.toBeNull();
    await act(async () => root.unmount());
    expect(unsubscribed).toBe(true);
    root = createRoot(container);
  });
});

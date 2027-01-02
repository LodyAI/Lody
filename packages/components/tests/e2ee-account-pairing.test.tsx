// @vitest-environment jsdom
import { toastManager } from '../src/lib/toast';
import {
  postHogPrivacy,
  installWorkspaceTelemetryScope,
  setTelemetryRouteTarget,
} from '../src/lib/posthog-privacy';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  E2eeAutomaticPairingState,
  E2eeAccountPairingRequestState,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Toast } from '@lody/ui';
import { CopyCodeButton } from '../src/components/e2ee/e2ee-copy-code-button';
import { E2eeAutomaticPairingPage } from '../src/components/pages/e2ee-automatic-pairing';
import { E2eeAutomaticPairingInbox } from '../src/components/pages/e2ee-automatic-pairing-inbox';
import { useE2eeDeviceRequests } from '../src/components/pages/e2ee-device-requests';
import { E2eeDeviceRequestsButton } from '../src/components/pages/e2ee-device-requests-button';
import { withAccountPairingCode } from '../src/lib/e2ee-account-pairing-ipc';
import {
  CODE,
  OLD_CODE,
  TYPO,
  NOW,
  preview,
  requesterHost,
  approverHost,
  shownPairingCode,
  typeInto,
} from './e2ee-account-pairing-test-helpers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));
// The QR drawing and camera are presentation.
vi.mock('../src/components/pages/e2ee-ledger-verification', () => ({
  LedgerQrCode: () => null,
  useQrCamera: () => ({ video: { current: null }, state: 'idle' }),
}));

let root: Root | undefined, container: HTMLDivElement | undefined;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  const currentRoot = root;
  const currentContainer = container;
  root = undefined;
  container = undefined;
  try {
    if (currentRoot) await act(async () => currentRoot.unmount());
  } finally {
    currentContainer?.remove();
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

describe('approving device', () => {
  /** A device in use that was told to let a computer in, so it asks for that one's code. */
  const show = async (host: ReturnType<typeof approverHost>) => {
    await act(async () =>
      root.render(
        <>
          <Toast.Provider manager={toastManager} timeout={0} />
          <E2eeAutomaticPairingInbox
            runtime={host.runtime as E2eeWorkspaceRuntime}
            opens={[{ workspaceId: 'w1', name: 'Alpha' }]}
          >
            <AddComputer />
          </E2eeAutomaticPairingInbox>
        </>
      )
    );
    await click('add a computer');
  };
  function AddComputer() {
    const requests = useE2eeDeviceRequests();
    return (
      requests?.addComputer && (
        <>
          <button onClick={requests.addComputer}>add a computer</button>
          <E2eeDeviceRequestsButton />
        </>
      )
    );
  }
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const press = async (id: string) => act(async () => find(id)!.click());
  const box = (id: string) => document.querySelector<HTMLElement>(`[data-workspace-id="${id}"]`)!;
  const enter = (value: string) => typeInto(find('e2ee-approval-code') as HTMLInputElement, value);
  const alert = () => document.querySelector('[role="alert"]')?.textContent;

  it('names the target, what stays out and the risk, and signs only the selected workspaces', async () => {
    const host = approverHost();
    await show(host);
    await enter(CODE);
    expect(host.inspected).toEqual([CODE]);
    expect(find('e2ee-approval-device')?.textContent).toContain('"name":"Synthetic phone"');
    expect(find('e2ee-approval-unavailable')?.textContent).toContain('"count":1');
    expect(document.body.textContent).toContain('e2ee.letIn.access');
    // Deselect Alpha: only Beta is signed.
    await act(async () => box('w1').click());
    expect(host.approved).toEqual([]);
    await press('e2ee-approval-authorize');
    expect(host.approved).toEqual([['w2']]);
    expect(find('e2ee-device-dialog')).toBeNull();
    expect(document.body.textContent).toContain(
      'e2ee.letIn.done {"name":"Synthetic phone","workspaces":"Beta"}'
    );
  });

  it('shows a requested name without characters that reorder the text around it', async () => {
    const host = approverHost();
    const inspect = host.runtime.inspectAccountPairing!;
    host.runtime.inspectAccountPairing = async (code) => ({
      ...(await inspect(code))!,
      deviceName: 'Phone\u202e\u2069 eno',
    });
    await show(host);
    await enter(CODE);
    expect(find('e2ee-approval-device')?.textContent).toContain('"name":"Phone eno"');
    expect(document.body.textContent).not.toMatch(/\p{Cf}/u);
  });

  it('cannot approve with every workspace deselected', async () => {
    const host = approverHost();
    await show(host);
    await enter(CODE);
    for (const id of ['w1', 'w2']) await act(async () => box(id).click());
    expect((find('e2ee-approval-authorize') as HTMLButtonElement).disabled).toBe(true);
    expect(host.approved).toEqual([]);
  });

  it('names typing mistakes before any request and refuses a tampered request', async () => {
    const host = approverHost();
    await show(host);
    await enter(TYPO);
    expect(alert()).toBe('e2ee.accountPair.code.checksum');
    await enter(`U${CODE.slice(1)}`);
    expect(alert()).toBe('e2ee.accountPair.code.character');
    // Half a code is no mistake yet, until the person says it is all of it.
    await enter(CODE.slice(0, 20));
    expect(alert()).toBeUndefined();
    await act(async () => document.querySelector('form')!.requestSubmit());
    expect(alert()).toBe('e2ee.accountPair.code.length');
    expect(host.inspected).toEqual([]);
    host.failure = Object.assign(new Error('tag mismatch'), { code: 'pairing-tampered' });
    await enter(CODE);
    expect(alert()).toBe('e2ee.accountPair.error.pairing-tampered');
    expect(find('e2ee-approval-authorize')).toBeNull();
    host.failure = null;
    host.request = null;
    await enter(OLD_CODE);
    expect(alert()).toContain('e2ee.letIn.noRequest.computer');
    // An outage says nothing about the code: the same one can be tried again.
    host.failure = new TypeError('Failed to fetch');
    await enter(CODE);
    host.failure = null;
    host.request = preview;
    await press('e2ee-approval-again');
    expect(find('e2ee-approval-authorize')).not.toBeNull();
  });

  const close = () =>
    act(async () => document.querySelector<HTMLElement>('[aria-label="common.close"]')!.click());

  it('says once that a device is not in yet when nothing more can be done about it', async () => {
    const host = approverHost();
    const review = {
      id: 'announced',
      workspaceId: 'w1',
      workspaceName: 'Alpha',
      deviceName: 'Lody desktop',
      expiresAt: NOW + 600_000,
      phase: 'waiting',
    };
    let rows: object[] = [review];
    const undelivered = (ids: readonly string[]) => ({
      workspaces: ids.map((workspaceId) => ({
        workspaceId,
        outcome: 'awaiting-delivery' as const,
      })),
    });
    Object.assign(host.runtime, {
      pendingAutomaticPairing: async () => rows,
      verifyAutomaticPairingCode: async () => {
        const [alpha] = preview.workspaces;
        rows = [{ ...review, deviceName: 'Studio', requestId: 'request-1', workspaces: [alpha] }];
        return rows[0];
      },
      approveAutomaticPairing: async (_id: string, ids: readonly string[]) => undelivered(ids),
    });
    host.runtime.approveAccountPairing = async ({ workspaceIds }) => undelivered(workspaceIds);
    await show(host);
    await enter(CODE);
    await press('e2ee-approval-authorize');
    await close();
    // Another computer of this account answered it, so it is announced no longer.
    rows = [];
    await tick(2000);
    const notice = 'e2ee.letIn.unfinished {"name":"Studio"}';
    expect(document.body.textContent).toContain(notice);
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
    expect(document.body.textContent).not.toContain(notice);
    for (let poll = 0; poll < 5; poll++) await tick(2000);
    expect(document.body.textContent).not.toContain(notice);
  });

  it('keeps a question whose Allow failed late within reach, whatever the window shows by then', async () => {
    const host = approverHost();
    let fail!: (failure: Error) => void;
    host.runtime.approveAccountPairing = () => new Promise((_, reject) => (fail = reject));
    await show(host);
    await enter(CODE);
    await press('e2ee-approval-authorize');
    await click('add a computer');
    await act(async () => fail(new TypeError('Failed to fetch')));
    await close();
    await click('e2ee.auto.inbox');
    // The host may have signed, so it goes on with the same workspaces.
    expect(document.body.textContent).toContain('"name":"Synthetic phone"');
    expect(find('e2ee-let-in-retry')).not.toBeNull();
  });

  it('keeps the retry of a device that is only partly in while another one is let in', async () => {
    const host = approverHost();
    const asked: string[] = [];
    let beta: 'admitted' | 'not-admitted' = 'not-admitted';
    host.runtime.approveAccountPairing = async ({ requestId, workspaceIds }) => {
      asked.push(`${requestId}: ${workspaceIds.join()}`);
      return {
        workspaces: workspaceIds.map((workspaceId) => ({
          workspaceId,
          outcome: workspaceId === 'w2' ? beta : 'admitted',
        })),
      };
    };
    await show(host);
    await enter(CODE);
    await press('e2ee-approval-authorize');
    await close();
    // The next computer takes over the window, is let in and closes it.
    beta = 'admitted';
    host.request = { ...preview, requestId: 'request-2', deviceName: 'Studio' };
    await click('add a computer');
    await enter(OLD_CODE);
    await press('e2ee-approval-authorize');
    expect(document.body.textContent).toContain('e2ee.letIn.done {"name":"Studio"');
    await click('e2ee.auto.inbox');
    expect(document.body.textContent).toContain('"name":"Synthetic phone"');
    await press('e2ee-let-in-retry');
    expect(asked).toEqual(['request-1: w1,w2', 'request-2: w1,w2', 'request-1: w1,w2']);
    expect(document.body.textContent).toContain('e2ee.letIn.done {"name":"Synthetic phone"');
    await tick(2000);
    expect(() => button('e2ee.auto.inbox')).toThrow();
  });

  /** Two computers announced themselves; each is checked under any code. */
  const twoComputers = () => {
    const [alpha, beta] = preview.workspaces;
    const announced = ['First', 'Second'].map((deviceName) => ({
      id: deviceName,
      workspaceId: 'w1',
      workspaceName: 'Alpha',
      deviceName,
      expiresAt: NOW + 600_000,
      phase: 'waiting' as const,
    }));
    let rows: object[] = announced;
    const approved: [string, readonly string[]][] = [];
    const verify = async (id: string) => {
      const row = {
        ...announced.find((item) => item.id === id)!,
        requestId: id,
        workspaces: [alpha, beta],
      };
      rows = rows.map((item) => ('id' in item && item.id === id ? row : item));
      return row;
    };
    const host = approverHost();
    Object.assign(host.runtime, {
      pendingAutomaticPairing: async () => rows,
      verifyAutomaticPairingCode: verify,
      approveAutomaticPairing: async (id: string, ids: readonly string[]) => {
        approved.push([id, ids]);
        return { workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' })) };
      },
    });
    const open = async () =>
      act(async () => root.render(<Computers runtime={host.runtime as E2eeWorkspaceRuntime} />));
    return { host, approved, verify, open };
  };
  function Computers({ runtime }: { runtime: E2eeWorkspaceRuntime }) {
    return (
      <E2eeAutomaticPairingInbox runtime={runtime} opens={[{ workspaceId: 'w1', name: 'Alpha' }]}>
        <E2eeDeviceRequestsButton />
      </E2eeAutomaticPairingInbox>
    );
  }
  const reviewWaiting = async (index: number) => {
    await click('e2ee.auto.inbox');
    const cards = document.querySelectorAll<HTMLElement>(
      '[data-testid="e2ee-device-request-review"]'
    );
    await act(async () => cards[index]!.click());
  };

  it('checks the code of one computer while that of another is still being checked', async () => {
    const { host, verify, open } = twoComputers();
    let answerFirst!: () => void;
    Object.assign(host.runtime, {
      verifyAutomaticPairingCode: async (id: string) => {
        if (id === 'First') await new Promise<void>((resolve) => (answerFirst = resolve));
        return verify(id);
      },
    });
    await open();
    await enter(CODE);
    expect(document.body.textContent).toContain('e2ee.letIn.checking');
    await close();
    await tick(2000);
    expect(document.body.textContent).not.toContain('e2ee.letIn.checking');
    await enter(OLD_CODE);
    expect(find('e2ee-approval-device')?.textContent).toContain('"name":"Second"');
    // The late answer about the first one changes nothing in this question.
    await act(async () => box('w2').click());
    await act(async () => answerFirst());
    expect(find('e2ee-approval-device')?.textContent).toContain('"name":"Second"');
    expect(box('w2').getAttribute('aria-checked')).toBe('false');
  });

  it('keeps a workspace unticked for one computer while the code of another is entered', async () => {
    const { approved, open } = twoComputers();
    await open();
    await enter(CODE);
    await act(async () => box('w2').click());
    await close();
    await tick(2000);
    await enter(CODE.slice(0, 9));
    await close();
    await reviewWaiting(0);
    expect(find('e2ee-approval-device')?.textContent).toContain('"name":"First"');
    expect(find('e2ee-approval-authorize')?.textContent).toBe(
      'e2ee.letIn.allowOne {"workspace":"Alpha"}'
    );
    await press('e2ee-approval-authorize');
    expect(approved).toEqual([['First', ['w1']]]);
  });

  it('declines without signing anything', async () => {
    const host = approverHost();
    await show(host);
    await enter(CODE);
    await press('e2ee-approval-refuse');
    expect(host.declined).toEqual(['request-1']);
    expect(host.approved).toEqual([]);
    expect(document.body.textContent).toContain('e2ee.letIn.refused.title');
  });

  it('offers nothing on a host without account pairing', async () => {
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingInbox
          runtime={{} as E2eeWorkspaceRuntime}
          opens={[{ workspaceId: 'w1', name: 'Alpha' }]}
        >
          <AddComputer />
        </E2eeAutomaticPairingInbox>
      )
    );
    expect(container.innerHTML).toBe('');
  });
});

describe('account pairing relay operations', () => {
  it('reach the relay only on a platform with workspace cloud access, never on local', async () => {
    const { cloudOperations } = await import('../src/lib/cloud-api-operations');
    const { PlatformContext, useCloudMutation } = await import('@lody/platform/react');
    const { createLocalPlatformProvider, CloudCapabilityUnavailableError } =
      await import('@lody/platform');
    let submit: ((args: never) => Promise<unknown>) | undefined;
    function Probe() {
      submit = useCloudMutation(cloudOperations.e2eeAccountPairing.submit) as never;
      return null;
    }
    const local = createLocalPlatformProvider({
      session: { status: 'unauthenticated' },
      workspaces: { status: 'ready', workspaces: [], activeWorkspaceId: null },
    } as never);
    await act(async () =>
      root.render(
        <PlatformContext.Provider value={local}>
          <Probe />
        </PlatformContext.Provider>
      )
    );
    await expect(submit!({} as never)).rejects.toBeInstanceOf(CloudCapabilityUnavailableError);
  });
});

describe('automatic pairing product flow', () => {
  /** A waiting runtime for one workspace whose request the page may cancel. */
  const waitingRuntime = (
    cancelled: string[],
    phase: E2eeAutomaticPairingState['phase'] = 'waiting'
  ): E2eeWorkspaceRuntime => {
    const unused = async (): Promise<never> => {
      throw new Error('Unexpected runtime operation');
    };
    return {
      account: unused,
      recordCreated: unused,
      open: unused,
      close: unused,
      status: unused,
      refresh: unused,
      contentStreamsToken: unused,
      seal: unused,
      openContent: unused,
      ingestLedgerRecords: unused,
      ledgerView: unused,
      automaticPairingState: async () => ({
        id: 'request',
        workspaceId: 'w1',
        workspaceName: 'Alpha',
        deviceName: 'Phone',
        pairingString: phase === 'waiting' ? CODE : null,
        expiresAt: NOW + 300_000,
        phase,
      }),
      cancelAutomaticPairing: async (workspaceId) => {
        cancelled.push(workspaceId);
      },
    };
  };
  const testId = (id: string) => container!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const pressId = async (id: string) => {
    const found = testId(id);
    if (!found) throw new Error(`missing ${id}`);
    await act(async () => found.click());
  };
  type LostAccess = NonNullable<Parameters<typeof E2eeAutomaticPairingPage>[0]['lostAccess']>;
  const renderWaiting = async (runtime: E2eeWorkspaceRuntime, lostAccess?: LostAccess) => {
    await act(async () =>
      root!.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {}}
          onBack={() => {}}
          {...(lostAccess ? { lostAccess } : {})}
        />
      )
    );
    await tick(0);
  };
  it.each(['waiting', 'expired', 'revoked', 'declined', 'cancelled'] as const)(
    'keeps the ways out without another device at hand while pairing is %s',
    async (phase) => {
      await renderWaiting(waitingRuntime([], phase), {
        workspaceName: 'Alpha',
        accountRole: 'owner',
        onBackToWorkspaces: () => {},
        onRemoved: () => {},
      });
      // After a refusal the page shows a new code first, and the ways out are one step on.
      if (phase === 'declined') await click('e2ee.openHere.nothingThere');
      await pressId('e2ee-lost-access-entry');
      expect(testId('e2ee-lost-access-ask')).not.toBeNull();
    }
  );
  /** An account removal port whose submit the test settles by hand. */
  const removalPort = (listed: () => Promise<boolean | null>) => {
    const port = {
      submits: [] as string[],
      settle: null as null | { resolve: () => void; reject: (error: unknown) => void },
      refreshes: 0,
      removal: {
        submit: (workspaceId: string) =>
          new Promise<void>((resolve, reject) => {
            port.submits.push(workspaceId);
            port.settle = { resolve, reject };
          }),
        listed: () => listed(),
        refresh: () => {
          port.refreshes++;
          // Refreshing the list after a removal may fail; that never undoes it.
          throw new Error('list refresh failed');
        },
      },
    };
    return port;
  };
  const typeName = (value: string) =>
    typeInto(container!.querySelector<HTMLInputElement>('#e2ee-lost-access-name')!, value);
  /** The owner's last resort, behind everything that could still help. */
  const openDeletion = async () => {
    await pressId('e2ee-lost-access-entry');
    await click('e2ee.away.ask.none');
    expect(testId('e2ee-lost-access-delete')).toBeNull();
    await pressId('e2ee-nobody-else-opens');
    await pressId('e2ee-lost-access-delete');
  };
  const pressMethod = (method: 'passkey' | 'password' | 'file') =>
    act(async () =>
      container!.querySelector<HTMLButtonElement>(`[data-lost-all-method="${method}"]`)!.click()
    );
  const offeredMethods = () =>
    [...container!.querySelectorAll('[data-lost-all-method]')].map((way) =>
      way.getAttribute('data-lost-all-method')
    );
  /** Nothing of the page before survives, as after a reload. */
  const freshPage = async () => {
    await act(async () => root!.unmount());
    root = createRoot(container!);
  };

  it('restores from a configured backup when no other authorized device exists, and only this workspace ends its request', async () => {
    const cancelled: string[] = [];
    const restores: string[] = [];
    let recovered = 0,
      checked = 0;
    const runtime = waitingRuntime(cancelled);
    // A host that knows nothing about the account has no way out to ask about.
    await renderWaiting(runtime);
    expect(await shownPairingCode()).toBe(CODE);
    expect(testId('e2ee-lost-access-entry')).toBeNull();

    let restoreResults: { workspaceId?: string; name: string; outcome: string }[] = [
      // Another workspace restored, this one not covered by the backup.
      { workspaceId: 'w2', name: 'Alpha', outcome: 'Committed' },
    ];
    const lostAccess = (): LostAccess => ({
      workspaceName: 'Alpha',
      accountRole: 'owner',
      recovery: {
        passkeyAvailable: true,
        restore: async (method) => {
          restores.push(method);
          return { outcome: 'restored', results: restoreResults };
        },
        onRecovered: () => {
          recovered++;
        },
        onCheck: () => {
          checked++;
        },
      },
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await renderWaiting(runtime, lostAccess());

    // Looking for another way, and going back to use another device, keep the request.
    await pressId('e2ee-lost-access-entry');
    await click('e2ee.away.ask.none');
    expect(testId('e2ee-who-can-help')).not.toBeNull();
    await pressId('e2ee-pairing-back');
    await click('e2ee.away.ask.device');
    expect(await shownPairingCode()).toBe(CODE);
    expect(cancelled).toEqual([]);

    // The passkey goes first when this device can use one, and starts only on its press.
    await pressId('e2ee-lost-access-entry');
    expect(offeredMethods()).toEqual(['passkey', 'password', 'file']);
    expect(restores).toEqual([]);
    await pressMethod('passkey');
    expect(restores).toEqual(['passkey']);
    // Another workspace's success never ends this workspace's pending approval,
    // even when the names match.
    expect(text()).toContain('e2ee.away.notIn.title');
    expect(testId('e2ee-lost-all-open')).toBeNull();
    expect(cancelled).toEqual([]);
    expect(recovered).toBe(0);

    // A host that names no workspace IDs cannot say which row is this one: the page
    // re-reads this device's status instead, and keeps the request.
    await pressId('e2ee-pairing-back');
    restoreResults = [{ name: 'Alpha', outcome: 'Committed' }];
    await pressMethod('passkey');
    expect(testId('e2ee-lost-all-open')).toBeNull();
    await pressId('e2ee-lost-all-check');
    expect(checked).toBe(1);
    expect(recovered).toBe(0);
    expect(cancelled).toEqual([]);

    await pressId('e2ee-pairing-back');
    restoreResults = [
      { workspaceId: 'w1', name: 'Alpha', outcome: 'Committed' },
      { workspaceId: 'w3', name: 'Design', outcome: 'Failed' },
    ];
    await pressMethod('passkey');
    expect(testId('e2ee-lost-all-results')!.querySelector('h1')?.textContent).toBe(
      'e2ee.away.in.summary {"restored":1,"total":2}'
    );
    const rows = [...testId('e2ee-lost-all-rows')!.querySelectorAll('li')];
    expect(rows.map((row) => row.textContent)).toEqual([
      'Alpha',
      'Designe2ee.lostAll.result.failed',
    ]);
    expect(rows.map((row) => row.querySelector('[aria-label="common.done"]') !== null)).toEqual([
      true,
      false,
    ]);
    // The backup admitted this device, so nobody is asked about it while the person reads on,
    // and no way leads back to the code.
    expect(cancelled).toEqual(['w1']);
    expect(testId('e2ee-pairing-back')).toBeNull();
    expect(recovered).toBe(0);
    await pressId('e2ee-lost-all-open');
    expect(cancelled).toEqual(['w1']);
    expect(recovered).toBe(1);
  });

  it('keeps a settling or failed restore of this workspace away from deletion, and opens a partial key restore', async () => {
    const cancelled: string[] = [];
    let recovered = 0,
      checked = 0;
    let restoreResults: {
      workspaceId?: string;
      name: string;
      outcome: string;
      partialEpochKey?: boolean;
    }[] = [{ workspaceId: 'w1', name: 'Alpha', outcome: 'Unconfirmed' }];
    await renderWaiting(waitingRuntime(cancelled), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      recovery: {
        passkeyAvailable: true,
        restore: async () => ({ outcome: 'restored', results: restoreResults }),
        onRecovered: () => {
          recovered++;
        },
        onCheck: () => {
          checked++;
        },
      },
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await pressId('e2ee-lost-access-entry');
    const restoreAgain = () => pressMethod('passkey');
    const results = () => testId('e2ee-lost-all-results')!;
    const offersHelp = () => results().textContent!.includes('e2ee.away.ask.whoCanHelp');

    await restoreAgain();
    expect(results().textContent).toContain('e2ee.away.waiting.title');
    expect(offersHelp()).toBe(false);
    await pressId('e2ee-lost-all-check');
    expect(checked).toBe(1);

    await pressId('e2ee-pairing-back');
    restoreResults = [{ workspaceId: 'w1', name: 'Alpha', outcome: 'Failed' }];
    await restoreAgain();
    expect(results().textContent).toContain('e2ee.away.failed.title');
    expect(offersHelp()).toBe(false);
    // Trying again leads to every way the account may have set up.
    await pressId('e2ee-lost-all-again');
    expect(offeredMethods()).toEqual(['passkey', 'password', 'file']);

    restoreResults = [{ workspaceId: 'w1', name: 'Alpha', outcome: 'not-backed-up' }];
    await pressMethod('file');
    expect(results().textContent).toContain('e2ee.away.notIn.title');
    expect(offersHelp()).toBe(true);

    // Every Back leads to the step before, without the result that was tried again.
    await click('e2ee.away.ask.whoCanHelp');
    await pressId('e2ee-pairing-back');
    expect(results().textContent).toContain('e2ee.away.notIn.title');
    await pressId('e2ee-pairing-back');
    expect(cancelled).toEqual([]);
    restoreResults = [
      { workspaceId: 'w1', name: 'Alpha', outcome: 'Committed', partialEpochKey: true },
    ];
    await pressMethod('passkey');
    expect(results().querySelector('h1')?.textContent).toBe('e2ee.recovery.restoreStatus.partial');
    expect(testId('e2ee-lost-all-rows')!.textContent).toContain('e2ee.away.in.olderKey');
    expect(results().querySelector('[aria-label="common.done"]')).toBeNull();
    expect(cancelled).toEqual(['w1']);
    await pressId('e2ee-lost-all-open');
    expect(recovered).toBe(1);
  });

  /** Starts a restore whose results the test reports one by one. */
  const startRestore = async () => {
    const host = {
      cancelled: [] as string[],
      requested: 0,
      report: (_row: { workspaceId: string; name: string; outcome: string }) => {},
      interrupt: () => {},
      finish: () => {},
    };
    const runtime = waitingRuntime(host.cancelled);
    const announced = runtime.automaticPairingState!;
    // Like the real host: a withdrawn request is gone, and the page may make a new one.
    runtime.automaticPairingState = async (id) =>
      host.cancelled.length > 0 ? null : announced(id);
    runtime.startAutomaticPairing = async (id) => {
      host.requested++;
      return (await announced(id))!;
    };
    await renderWaiting(runtime, {
      workspaceName: 'Alpha',
      accountRole: 'member',
      recovery: {
        passkeyAvailable: true,
        restore: (_method, _options, onProgress) => {
          if (onProgress) host.report = onProgress;
          return new Promise((resolve, reject) => {
            host.interrupt = () => reject(new Error('network'));
            host.finish = () =>
              resolve({
                outcome: 'restored',
                results: [
                  { workspaceId: 'w2', name: 'Beta', outcome: 'Committed' },
                  { workspaceId: 'w1', name: 'Alpha', outcome: 'Committed' },
                  // An earlier membership of the same person; it has nothing left to open.
                  { workspaceId: 'w1', name: 'Alpha', outcome: 'Failed' },
                ],
              });
          });
        },
        onRecovered: () => {},
      },
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await pressId('e2ee-lost-access-entry');
    await pressMethod('passkey');
    await act(async () => host.report({ workspaceId: 'w2', name: 'Beta', outcome: 'Committed' }));
    return host;
  };
  const ALPHA_IN = { workspaceId: 'w1', name: 'Alpha', outcome: 'Committed' };

  it('keeps the restored sibling and offers retry, not removal, when recovery was interrupted', async () => {
    const host = await startRestore();
    await act(async () => host.interrupt());
    expect(testId('e2ee-lost-all-rows')!.textContent).toContain('Beta');
    const result = testId('e2ee-lost-all-results')!.textContent;
    expect(result).toContain('e2ee.away.failed.title');
    expect(result).not.toContain('e2ee.away.ask.whoCanHelp');
    expect(host.cancelled).toEqual([]);
    await pressId('e2ee-lost-all-again');
    await pressMethod('passkey');
    await act(async () => host.finish());
    expect(testId('e2ee-lost-all-open')).not.toBeNull();
  });

  it('shows each restored workspace as soon as the host is done with it, and keeps what opened', async () => {
    const host = await startRestore();
    // This workspace is still being restored, which is no reason to give it up.
    expect(testId('e2ee-lost-all-results')!.textContent).toContain('e2ee.away.running.title');
    expect(testId('e2ee-lost-all-rows')!.textContent).toContain('Beta');
    expect(testId('e2ee-lost-all-open')).toBeNull();
    expect(host.cancelled).toEqual([]);
    await act(async () => host.report(ALPHA_IN));
    expect(testId('e2ee-lost-all-open')).not.toBeNull();
    expect(testId('e2ee-lost-all-results')!.textContent).toContain('e2ee.away.running.title');
    // It is in: the other devices stop asking now, and this one asks for nothing new.
    expect(host.cancelled).toEqual(['w1']);
    await act(async () => host.finish());
    expect(testId('e2ee-lost-all-results')!.textContent).toContain('e2ee.away.in.title');
    expect(testId('e2ee-lost-all-open')).not.toBeNull();
    expect(testId('e2ee-lost-all-rows')!.textContent).toBe('AlphaBeta');
    await tick(10_000);
    expect(host.cancelled).toEqual(['w1']);
    expect(host.requested).toBe(0);
  });

  it('says that this device is in, wherever the person went while it was being restored', async () => {
    const host = await startRestore();
    await pressId('e2ee-pairing-back');
    await pressId('e2ee-pairing-back');
    expect(await shownPairingCode()).toBe(CODE);
    await act(async () => host.report(ALPHA_IN));
    expect(await shownPairingCode()).not.toBe(CODE);
    expect(testId('e2ee-lost-all-open')).not.toBeNull();
  });

  it('opens the file chooser with the press where a file is the only way', async () => {
    const attempts: string[] = [];
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'member',
      recovery: {
        passkeyAvailable: false,
        plan: {
          hasVault: true,
          methods: { hasFile: true, hasPassword: false, hasPasskey: false },
        },
        restore: async (method) => {
          attempts.push(method);
          return { outcome: 'cancelled' };
        },
        onRecovered: () => {},
      },
      onRemoved: () => {},
    });
    await pressId('e2ee-lost-access-entry');
    await act(async () => {
      button('e2ee.recovery.file').click();
      // A browser opens it only during the press.
      expect(attempts).toEqual(['file']);
    });
    expect(offeredMethods()).toEqual(['file']);
    // Dismissed, it can be opened again.
    await pressMethod('file');
    expect(attempts).toEqual(['file', 'file']);
  });

  it('never starts the passkey for a person who chooses the password', async () => {
    const attempts: string[] = [];
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'member',
      recovery: {
        passkeyAvailable: true,
        // A new device cannot tell whether the account has a passkey.
        plan: { hasVault: true, methods: { hasFile: true, hasPassword: true, hasPasskey: null } },
        restore: async (method) => {
          attempts.push(method);
          if (method === 'passkey') throw new Error('e2ee_recovery_authentication');
          return { outcome: 'cancelled' };
        },
        onRecovered: () => {},
      },
      onRemoved: () => {},
    });
    await pressId('e2ee-lost-access-entry');
    await pressMethod('password');
    expect(testId('e2ee-lost-all-password')).not.toBeNull();
    expect(attempts).toEqual([]);

    // A passkey that fails leaves every method in sight, with the reason beside them.
    await pressId('e2ee-pairing-back');
    await pressMethod('passkey');
    expect(attempts).toEqual(['passkey']);
    const alert = () => container!.querySelector('[role="alert"]')?.textContent;
    expect(alert()).toBe('e2ee.recovery.wrongPasskey');
    expect(offeredMethods()).toEqual(['passkey', 'password', 'file']);

    // Whoever goes on to the password leaves that failure behind.
    await pressMethod('password');
    expect(alert()).toBeUndefined();
    await typeInto(testId('e2ee-lost-all-password') as HTMLInputElement, 'twelve-chars-pass');
    await pressId('e2ee-lost-all-submit');
    expect(attempts).toEqual(['passkey', 'password']);
  });

  it('falls back to recovery password when passkey is unavailable and validates password restore', async () => {
    const PASSWORD = 'correct-horse-battery-staple';
    const cancelled: string[] = [];
    const attempts: Array<{ method: string; password?: string }> = [];
    let recovered = 0;
    await renderWaiting(waitingRuntime(cancelled), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      recovery: {
        passkeyAvailable: false,
        restore: async (method, options) => {
          attempts.push({ method, password: options?.password });
          if (options?.password !== PASSWORD) throw new Error('e2ee_recovery_authentication');
          return {
            outcome: 'restored',
            results: [{ workspaceId: 'w1', name: 'Alpha', outcome: 'Committed' }],
          };
        },
        onRecovered: () => {
          recovered++;
        },
      },
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    expect(testId('e2ee-open-with-passkey')).toBeNull();
    await pressId('e2ee-lost-access-entry');
    // Without a passkey here, the person picks among the ways that can work.
    expect(offeredMethods()).toEqual(['password', 'file']);
    await pressMethod('password');

    const submit = () => testId('e2ee-lost-all-submit') as HTMLButtonElement;
    const alert = () => container!.querySelector('[role="alert"]')?.textContent;
    const enter = async (value: string) => {
      await typeInto(testId('e2ee-lost-all-password') as HTMLInputElement, value);
      // What was said about the last password is not about this one.
      expect(alert()).toBeUndefined();
      await act(async () => submit().click());
    };
    expect(submit().disabled).toBe(true);
    // Too short to be a recovery password, so the host is not asked.
    await enter('too-short');
    expect(alert()).toBe('e2ee.away.typed.invalid');
    expect(attempts).toEqual([]);

    await enter('wrong-password-1234');
    expect(alert()).toBe('e2ee.away.typed.wrong');

    await enter(PASSWORD);
    expect(attempts).toEqual([
      { method: 'password', password: 'wrong-password-1234' },
      { method: 'password', password: PASSWORD },
    ]);
    await pressId('e2ee-lost-all-open');
    expect(recovered).toBe(1);
    expect(cancelled).toEqual(['w1']);
  });

  it('lets an account owner with no authorized device delete the workspace, reporting background cleanup even when the list refresh fails', async () => {
    let removed = 0;
    const port = removalPort(async () => true);
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      removal: port.removal,
      onBackToWorkspaces: () => {},
      onRemoved: () => {
        removed++;
      },
    });
    await openDeletion();
    const submit = () => testId('e2ee-lost-access-submit') as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    await typeName('Alph');
    expect(submit().disabled).toBe(true);
    await typeName('Alpha');
    await act(async () => submit().click());
    expect(port.submits).toEqual(['w1']);
    await act(async () => port.settle!.resolve());
    const done = testId('e2ee-lost-access-removed');
    expect(done?.textContent).toContain('e2ee.lostAccess.deleted');
    expect(done?.textContent).toContain('e2ee.lostAccess.cleanupPending');
    expect(port.refreshes).toBe(1);
    await click('e2ee.lostAccess.continue');
    expect(removed).toBe(1);
  });

  it('tells a member who can invite them again, offers them no deletion, and shows a server refusal of an owner hint as refused', async () => {
    const people = [
      { userId: 'me', role: 'member', name: 'Lin Xiao' },
      { userId: 'u2', role: 'admin', name: 'Zhou Yuan' },
      { userId: 'u3', role: 'owner', name: 'Chen Mo' },
      { userId: 'u4', role: 'member', name: 'Someone Else' },
    ];
    const memberPort = removalPort(async () => true);
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'member',
      me: { id: 'me', name: 'Lin Xiao', email: 'lin@example.com' },
      removal: { ...memberPort.removal, people: () => people },
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await pressId('e2ee-lost-access-entry');
    await click('e2ee.away.ask.none');
    const help = testId('e2ee-who-can-help')!.textContent;
    expect(help).toContain('e2ee.away.invite.ask {"name":"Chen Mo"}');
    expect(help).toContain('"names":"Zhou Yuan"');
    expect(help).toContain('e2ee.away.invite.request {"workspace":"Alpha"}');
    expect(help).toContain('e2ee.away.invite.text {"workspace":"Alpha"}');
    expect(help).toContain('e2ee.away.invite.message {"workspace":"Alpha","me":"Lin Xiao"}');
    expect(help).not.toContain('Someone Else');
    expect(testId('e2ee-nobody-else-opens')).toBeNull();
    expect(testId('e2ee-lost-access-delete')).toBeNull();
    await freshPage();

    // A stale owner hint: the server decides, and the workspace is still listed.
    const port = removalPort(async () => true);
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      removal: port.removal,
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await openDeletion();
    await typeName('Alpha');
    await pressId('e2ee-lost-access-submit');
    await act(async () => port.settle!.reject({ status: 403, message: 'not allowed' }));
    expect(testId('e2ee-lost-access-refused')?.textContent).toContain(
      'e2ee.lostAccess.refused.notOwner'
    );
    expect(testId('e2ee-lost-access-removed')).toBeNull();
    expect(port.refreshes).toBe(0);
  });

  it('never reports an unanswered deletion as failed: the workspace list decides, and a late success still lands', async () => {
    // This case owns its timeouts: reinstall the clock with setTimeout faked too.
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
    });
    vi.setSystemTime(NOW);
    const { LOST_ACCESS_BOUND_MS, LOST_ACCESS_SLOW_MS } =
      await import('../src/components/pages/e2ee-removal-confirm');
    let listed: boolean | null = true;
    const port = removalPort(async () => listed);
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      removal: port.removal,
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await openDeletion();
    await typeName('Alpha');
    await pressId('e2ee-lost-access-submit');
    const phase = () => testId('e2ee-lost-access-confirm')?.getAttribute('data-lost-access-phase');
    await tick(LOST_ACCESS_SLOW_MS);
    expect(text()).toContain('e2ee.lostAccess.slow');
    await tick(LOST_ACCESS_BOUND_MS - LOST_ACCESS_SLOW_MS);
    // Still listed after the bound: unknown, never failed or deleted.
    expect(phase()).toBe('unknown');
    expect(testId('e2ee-lost-access-refused')).toBeNull();
    expect(port.refreshes).toBe(0);
    // A late success is still the truth.
    await act(async () => port.settle!.resolve());
    expect(testId('e2ee-lost-access-removed')).not.toBeNull();

    // A transport failure whose list read fails stays unknown; a retry that the list
    // then shows as gone is reported as deleted.
    await freshPage();
    const second = removalPort(async () => listed);
    listed = null;
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      removal: second.removal,
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await openDeletion();
    await typeName('Alpha');
    await pressId('e2ee-lost-access-submit');
    await act(async () => second.settle!.reject(new TypeError('Failed to fetch')));
    expect(phase()).toBe('unknown');
    listed = false;
    await pressId('e2ee-lost-access-submit');
    await act(async () => second.settle!.reject(new TypeError('Failed to fetch')));
    expect(testId('e2ee-lost-access-removed')).not.toBeNull();
    expect(second.submits).toHaveLength(2);
  });

  it('lets a pending deletion be left and still reports how it ended', async () => {
    const port = removalPort(async () => true);
    await renderWaiting(waitingRuntime([]), {
      workspaceName: 'Alpha',
      accountRole: 'owner',
      removal: port.removal,
      onBackToWorkspaces: () => {},
      onRemoved: () => {},
    });
    await openDeletion();
    await typeName('Alpha');
    await pressId('e2ee-lost-access-submit');
    await pressId('e2ee-pairing-back');
    expect(testId('e2ee-lost-access-confirm')).toBeNull();
    const reported = vi.spyOn(toastManager, 'add');
    await act(async () => port.settle!.resolve());
    expect(reported.mock.lastCall?.[0].title).toContain('e2ee.lostAccess.deleted');
    expect(port.refreshes).toBe(1);
    reported.mockRestore();
  });

  it('discards a late recovery result after switching account runtime and workspace', async () => {
    let release!: (state: E2eeAutomaticPairingState) => void;
    const pending = new Promise<E2eeAutomaticPairingState>((resolve) => {
      release = resolve;
    });
    let opened = false;
    const host = (workspaceId: string, name: string) =>
      ({
        automaticPairingState: async () => {
          throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
        },
        accountPairingRequest: async () => ({
          lookupId: (workspaceId === 'w1' ? 'a1' : 'b2').repeat(16),
          direction: 'approver-shows',
          pairingString: null,
          status: 'waiting',
          expiresAt: NOW + 600_000,
          workspaces: [{ workspaceId, name, state: 'pending' }],
        }),
        restartAutomaticPairing: async () => pending,
      }) as unknown as E2eeWorkspaceRuntime;
    const first = host('w1', 'Old Alpha'),
      second = host('w2', 'Current Beta');
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={first}
          workspaceId="w1"
          onJoined={() => {
            opened = true;
          }}
          onBack={() => {}}
        />
      )
    );
    await click('e2ee.auto.previous.review');
    await click('e2ee.auto.previous.endAndRestart');
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={second}
          workspaceId="w2"
          onJoined={() => {
            opened = true;
          }}
          onBack={() => {}}
        />
      )
    );
    await act(async () =>
      release({
        id: 'old',
        workspaceId: 'w1',
        workspaceName: 'Old Alpha',
        deviceName: 'Phone',
        pairingString: TYPO,
        expiresAt: NOW + 600_000,
        phase: 'joined',
      })
    );
    expect(opened).toBe(false);
    expect(text()).toContain('Current Beta');
    expect(text()).not.toContain('Old Alpha');
    expect(text()).not.toContain(TYPO);
    await click('e2ee.auto.previous.review');
    expect(text()).toContain('e2ee.auto.previous.confirm');
  });

  it('can be left while restart is hanging, and ignores the late result', async () => {
    let release!: (state: E2eeAutomaticPairingState) => void;
    const pending = new Promise<E2eeAutomaticPairingState>((resolve) => {
      release = resolve;
    });
    let backed = 0;
    let joined = 0;
    const runtime = {
      automaticPairingState: async () => {
        throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
      },
      accountPairingRequest: async () => ({
        lookupId: 'a1'.repeat(16),
        direction: 'approver-shows',
        pairingString: null,
        status: 'waiting',
        expiresAt: NOW + 600_000,
        workspaces: [{ workspaceId: 'w1', name: 'Old Alpha', state: 'pending' }],
      }),
      restartAutomaticPairing: async () => pending,
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root!.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {
            joined += 1;
          }}
          onBack={() => {
            backed += 1;
          }}
        />
      )
    );
    await click('e2ee.auto.previous.review');
    await click('e2ee.auto.previous.endAndRestart');
    await pressId('e2ee-pairing-back');
    expect(backed).toBe(1);
    await act(async () => root!.render(null));
    await act(async () =>
      release({
        id: 'late',
        workspaceId: 'w1',
        workspaceName: 'Old Alpha',
        deviceName: 'Phone',
        pairingString: CODE,
        expiresAt: NOW + 600_000,
        phase: 'joined',
      })
    );
    expect(joined).toBe(0);
  });
  it.each(['restart', 'replacement', 'during-confirmation', 'legacy'] as const)(
    'requires explicit confirmation for an existing device request and preserves replacements: %s',
    async (scenario) => {
      let native: E2eeAccountPairingRequestState = {
        lookupId: scenario === 'legacy' ? undefined : 'a1'.repeat(16),
        direction: 'approver-shows',
        pairingString: null,
        status: 'waiting',
        expiresAt: NOW + 600_000,
        workspaces: [{ workspaceId: 'w1', name: 'Previous Alpha', state: 'pending' }],
      };
      let fresh: E2eeAutomaticPairingState | null = null;
      const ended: string[] = [];
      const runtime = {
        automaticPairingState: async () => {
          if (fresh) return fresh;
          throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
        },
        accountPairingRequest: async () => structuredClone(native),
        restartAutomaticPairing: async (
          _workspaceId: string,
          input: { expectedLookupId: string }
        ) => {
          if (input.expectedLookupId !== native.lookupId)
            throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
          ended.push(input.expectedLookupId);
          native = { ...native, status: 'expired' };
          return (fresh = {
            id: 'fresh',
            workspaceId: 'w1',
            workspaceName: 'Alpha',
            deviceName: 'Phone',
            pairingString: CODE,
            expiresAt: NOW + 600_000,
            phase: 'waiting',
          });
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
      expect(native.status).toBe('waiting');
      expect(fresh).toBeNull();
      if (scenario === 'legacy') {
        expect(text()).toContain('e2ee.accountPair.error.pairing-update-required');
        expect(text()).not.toContain('e2ee.auto.previous.review');
        expect(ended).toEqual([]);
        return;
      }
      expect(text()).toContain('Previous Alpha');
      await click('e2ee.auto.previous.review');
      expect(text()).toContain('e2ee.auto.previous.confirm');
      expect(ended).toEqual([]);
      if (scenario === 'replacement' || scenario === 'during-confirmation') {
        native = {
          ...native,
          lookupId: 'b2'.repeat(16),
          workspaces: [{ workspaceId: 'w1', name: 'Replacement Beta', state: 'pending' }],
        };
        if (scenario === 'replacement') await tick(2000);
        else await click('e2ee.auto.previous.endAndRestart');
        expect(native.status).toBe('waiting');
        expect(fresh).toBeNull();
        expect(text()).toContain('Replacement Beta');
        expect(text()).not.toContain('e2ee.auto.previous.confirm');
        expect(ended).toEqual([]);
        await click('e2ee.auto.previous.review');
      }
      await click('e2ee.auto.previous.endAndRestart');
      expect(native.status).toBe('expired');
      expect(ended).toEqual([
        scenario === 'replacement' || scenario === 'during-confirmation'
          ? 'b2'.repeat(16)
          : 'a1'.repeat(16),
      ]);
      expect(await shownPairingCode()).toBe(CODE);
    }
  );
  it('shows the native request immediately and advances after verified admission without a check button', async () => {
    let saved: E2eeAutomaticPairingState | null = null;
    let opened = false;
    const waiting: E2eeAutomaticPairingState = {
      id: 'request',
      workspaceId: 'w1',
      workspaceName: 'Synthetic team',
      deviceName: 'Phone',
      expiresAt: NOW + 600_000,
      pairingString: CODE,
      phase: 'waiting',
    };
    const runtime = {
      automaticPairingState: async () => saved,
      startAutomaticPairing: async () => (saved = waiting),
      cancelAutomaticPairing: async () => {
        saved = { ...waiting, phase: 'cancelled' };
      },
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {
            opened = true;
          }}
          onBack={() => {}}
        />
      )
    );
    expect(await shownPairingCode()).toBe(CODE);
    expect(text()).toContain('Synthetic team');
    saved = { ...waiting, phase: 'syncing' };
    await tick(2000);
    expect(opened).toBe(true);
    expect(text()).toContain('e2ee.openHere.keys.title');
  });
  // Desktop IPC carries only the message; the reason must survive to the screen instead of a
  // generic "Pairing failed".
  it.each(['pairing-unavailable', 'pairing-rate-limited'])(
    'explains a relay refusal (%s) from the desktop host',
    async (code) => {
      await renderWaiting({
        ...waitingRuntime([]),
        automaticPairingState: async () => null,
        startAutomaticPairing: () =>
          withAccountPairingCode(
            Promise.reject(
              new Error(
                `Error invoking remote method 'e2ee.requestAccountPairing': Error: e2ee_${code}`
              )
            )
          ),
      });
      expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
        `e2ee.accountPair.error.${code}`
      );
    }
  );
  it('replaces the code on screen before it stops working, but not while nobody can see it', async () => {
    let saved: E2eeAutomaticPairingState | null = null;
    let started = 0;
    let reads = 0;
    let hint = () => {};
    const cancelled: string[] = [];
    const runtime = {
      automaticPairingState: async () => {
        reads += 1;
        return saved;
      },
      subscribeAutomaticPairing: (changed: () => void) => {
        hint = changed;
        return () => {};
      },
      startAutomaticPairing: async () => {
        started += 1;
        return (saved = {
          id: `request-${started}`,
          workspaceId: 'w1',
          workspaceName: 'Alpha',
          deviceName: 'Desk',
          pairingString: started === 1 ? OLD_CODE : CODE,
          expiresAt: Date.now() + 600_000,
          phase: 'waiting',
        });
      },
      cancelAutomaticPairing: async (id: string) => {
        cancelled.push(id);
        saved = null;
      },
    } as unknown as E2eeWorkspaceRuntime;
    await renderWaiting(runtime);
    expect(await shownPairingCode()).toBe(OLD_CODE);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await tick(541_000);
    expect(started).toBe(1);
    expect(cancelled).toEqual([]);
    visibility.mockRestore();
    await tick(2000);
    // The old one is withdrawn first, so nobody can still answer it.
    expect(cancelled).toEqual(['w1']);
    expect(started).toBe(2);
    expect(await shownPairingCode()).toBe(CODE);
    // Nobody answered for nine minutes, so from here on it asks far less often.
    reads = 0;
    for (let poll = 0; poll < 30; poll++) await tick(2000);
    expect(reads).toBeLessThan(10);
    saved = { ...saved!, phase: 'syncing' };
    await act(async () => hint());
    expect(text()).toContain('e2ee.openHere.keys.title');
  });
  it('after a refusal shows a computer a new code that no device is told about, and enters under it', async () => {
    const host = requesterHost();
    const request = host.runtime.requestAccountPairing!;
    let outages = 2;
    let announced = 0;
    let joined = 0;
    const runtime = {
      ...host.runtime,
      requestAccountPairing: async (input: Parameters<typeof request>[0]) => {
        if (outages-- === 2) throw new TypeError('Failed to fetch');
        const saved = await request(input);
        if (outages === 0) throw new TypeError('Lost reply');
        return saved;
      },
      automaticPairingState: async () => ({
        id: 'request',
        workspaceId: 'w1',
        workspaceName: 'Alpha',
        deviceName: 'Desk',
        pairingString: null,
        expiresAt: NOW + 600_000,
        phase: 'declined',
      }),
      startAutomaticPairing: async () => {
        announced += 1;
        throw new Error('unexpected');
      },
      cancelAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    await act(async () =>
      root!.render(
        <E2eeAutomaticPairingPage
          runtime={runtime}
          workspaceId="w1"
          onJoined={() => {
            joined += 1;
          }}
          onBack={() => {}}
        />
      )
    );
    await tick(0);
    expect(testId('e2ee-not-let-in')).not.toBeNull();
    expect(await shownPairingCode()).not.toBe(CODE);
    // It tries again by itself, however often that takes.
    await tick();
    const original = host.state;
    await tick();
    expect(await shownPairingCode()).toBe(CODE);
    expect(original?.direction).toBe('requester-shows');
    await tick(30_000);
    // Announced, it would ask again by itself on the device that just refused.
    expect(announced).toBe(0);
    expect(host.state).toEqual(original);
    host.state = {
      ...host.state!,
      status: 'joined',
      workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'joined', approval: 'approved' }],
    };
    await tick();
    expect(joined).toBe(1);
    expect(testId('e2ee-keys-on-the-way')).not.toBeNull();
  });
  it('renews only the unanswered code this computer showed after refusal and ends it on exit', async () => {
    const host = requesterHost();
    await renderWaiting({ ...waitingRuntime([], 'declined'), ...host.runtime });
    expect(await shownPairingCode()).toBe(CODE);
    host.nextCode = OLD_CODE;
    await tick(541_000);
    expect(await shownPairingCode()).toBe(OLD_CODE);
    expect(host.state?.pairingString).toBe(OLD_CODE);
    await act(async () => root!.render(null));
    expect(host.state).toBeNull();
  });
  it.each(['before submission', 'while polling', 'after a lost reply'])(
    'leaves another window’s code alone %s and can start again here',
    async (when) => {
      const host = requesterHost();
      const request = host.runtime.requestAccountPairing!;
      const other = requesterHost();
      other.nextCode = OLD_CODE;
      const replacement = await other.runtime.requestAccountPairing!({});
      if (when === 'before submission') host.state = replacement;
      let loseReply = when === 'after a lost reply';
      await renderWaiting({
        ...waitingRuntime([], 'declined'),
        ...host.runtime,
        requirePersonalComputer: when === 'before submission',
        requestAccountPairing: async (input) => {
          const saved = await request(input);
          if (!loseReply) return saved;
          loseReply = false;
          throw new TypeError('Lost reply');
        },
      });
      if (when === 'before submission') await pressId('e2ee-browser-consent-confirm');
      if (when === 'while polling') expect(await shownPairingCode()).toBe(CODE);
      if (when !== 'before submission') host.state = { ...replacement, expiresAt: NOW + 599_000 };
      await tick();
      expect(await shownPairingCode()).not.toBe(OLD_CODE);
      expect(await shownPairingCode()).not.toBe(CODE);
      expect(text()).toContain('e2ee.accountPair.error.pairing-elsewhere');
      await pressId('e2ee-start-again');
      expect(host.state?.pairingString).toBe(OLD_CODE);
      expect(await shownPairingCode()).not.toBe(OLD_CODE);
      host.state = null;
      await pressId('e2ee-start-again');
      expect(await shownPairingCode()).toBe(CODE);
      expect(await host.runtime.accountPairingRequest!()).toMatchObject({ pairingString: CODE });
    }
  );
  it('does not take over a request whose receipt lacked an exact lookup ID, even on restart', async () => {
    const host = requesterHost();
    const request = host.runtime.requestAccountPairing!;
    await renderWaiting({
      ...waitingRuntime([], 'declined'),
      ...host.runtime,
      requestAccountPairing: async (input) => {
        const saved = await request(input);
        return { ...saved, lookupId: undefined };
      },
    });
    expect(text()).toContain('e2ee.accountPair.error.pairing-update-required');
    expect(await shownPairingCode()).not.toBe(CODE);
    await pressId('e2ee-start-again');
    expect(text()).toContain('e2ee.accountPair.error.pairing-elsewhere');
    await act(async () => root!.render(null));
    expect(host.state?.pairingString).toBe(CODE);
  });
  it.each(['polled', 'unconfirmed'])(
    'preserves another window’s request on exit (%s submission)',
    async (which) => {
      const host = requesterHost();
      const request = host.runtime.requestAccountPairing!;
      await renderWaiting({
        ...waitingRuntime([], 'declined'),
        ...host.runtime,
        requestAccountPairing: async (input) => {
          const saved = await request(input);
          if (which === 'unconfirmed') throw new TypeError('Lost reply');
          return saved;
        },
      });
      expect(host.state?.pairingString).toBe(CODE);
      host.state = null;
      host.nextCode = OLD_CODE;
      const replacement = await request({});
      if (which === 'polled') await tick();
      await act(async () => root!.render(null));
      expect(host.state).toEqual(replacement);
    }
  );
  it('does not draw a replacement code after leaving during renewal', async () => {
    const host = requesterHost();
    const cancel = host.runtime.cancelAccountPairing!;
    let release!: () => void;
    const closing = new Promise<void>((resolve) => (release = resolve));
    await renderWaiting({
      ...waitingRuntime([], 'declined'),
      ...host.runtime,
      cancelAccountPairing: async (input) => {
        await closing;
        await cancel(input);
      },
    });
    expect(await shownPairingCode()).toBe(CODE);
    host.nextCode = OLD_CODE;
    await pressId('e2ee-auto-pair-new-code');
    await act(async () => root!.render(null));
    await act(async () => release());
    expect(host.state).toBeNull();
  });
  it('shows the code of an earlier request that names this workspace, and replaces exactly that one', async () => {
    const lookupId = 'a1'.repeat(16);
    const ended: string[] = [];
    let fresh: E2eeAutomaticPairingState | null = null;
    const runtime = {
      automaticPairingState: async () => {
        if (fresh) return fresh;
        throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
      },
      accountPairingRequest: async () => ({
        lookupId,
        direction: 'requester-shows',
        pairingString: OLD_CODE,
        status: 'waiting',
        expiresAt: NOW + 600_000,
        workspaces: [
          { workspaceId: 'w2', name: 'Beta', state: 'pending' },
          { workspaceId: 'w1', name: 'Alpha', state: 'pending' },
        ],
      }),
      restartAutomaticPairing: async (_id: string, input: { expectedLookupId: string }) => {
        ended.push(input.expectedLookupId);
        return (fresh = {
          id: 'fresh',
          workspaceId: 'w1',
          workspaceName: 'Alpha',
          deviceName: 'Desk',
          pairingString: CODE,
          expiresAt: NOW + 600_000,
          phase: 'waiting',
        });
      },
    } as unknown as E2eeWorkspaceRuntime;
    await renderWaiting(runtime);
    expect(testId('e2ee-previous-request')).toBeNull();
    expect(await shownPairingCode()).toBe(OLD_CODE);
    expect(ended).toEqual([]);
    await pressId('e2ee-auto-pair-new-code');
    expect(ended).toEqual([lookupId]);
    expect(await shownPairingCode()).toBe(CODE);
  });
  it('shows its own code once the earlier request is over by itself', async () => {
    const own = await waitingRuntime([]).automaticPairingState!('w1');
    let over = false;
    const runtime = {
      automaticPairingState: async () => {
        if (over) return own;
        throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
      },
      accountPairingRequest: async () => ({
        lookupId: 'a1'.repeat(16),
        direction: 'requester-shows',
        pairingString: OLD_CODE,
        status: 'waiting',
        expiresAt: NOW + 600_000,
        workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'pending' }],
      }),
      restartAutomaticPairing: async () => own,
    } as unknown as E2eeWorkspaceRuntime;
    await renderWaiting(runtime);
    expect(await shownPairingCode()).toBe(OLD_CODE);
    over = true;
    await tick(2000);
    expect(await shownPairingCode()).toBe(CODE);
  });
  it.each(['revoked', 'removed'] as const)(
    'stops showing an approved device as syncing once the runtime reports it %s',
    async (phase) => {
      const syncing: E2eeAutomaticPairingState = {
        id: 'request',
        workspaceId: 'w1',
        workspaceName: 'Synthetic team',
        deviceName: 'Phone',
        expiresAt: NOW + 600_000,
        pairingString: null,
        phase: 'syncing',
      };
      let saved = syncing;
      let starts = 0;
      const runtime = {
        automaticPairingState: async () => saved,
        startAutomaticPairing: async () => {
          starts += 1;
          return (saved = {
            ...syncing,
            id: 'again',
            pairingString: CODE,
            phase: 'waiting',
          });
        },
        cancelAutomaticPairing: async () => {},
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
      expect(text()).toContain('e2ee.openHere.keys.title');
      saved = { ...syncing, phase };
      await tick(2000);
      expect(text()).toContain(`e2ee.openHere.${phase}.title`);
      expect(text()).not.toContain('e2ee.openHere.keys.title');
      await tick(2000);
      expect(starts).toBe(0);
      if (phase === 'removed') {
        // Only a new invitation helps: no request of this device's own is offered.
        const answers = [...container.querySelectorAll('button')];
        expect(answers.map((button) => button.dataset.testid)).toEqual(['e2ee-pairing-back']);
        return;
      }
      await pressId('e2ee-auto-pair-again');
      expect(starts).toBe(1);
      expect(await shownPairingCode()).toBe(CODE);
      expect(text()).not.toContain('e2ee.openHere.keys.title');
    }
  );
  it('retains a deferred approval behind the device requests entry and authorizes only after the new device code is checked', async () => {
    const removeTelemetryScope = installWorkspaceTelemetryScope(() => 'ordinary-under-approval');
    setTelemetryRouteTarget('ordinary-under-approval', true);
    const replay = () =>
      postHogPrivacy.beforeSend({
        event: '$snapshot',
        properties: { $snapshot_data: ['synthetic private surface'] },
      });
    let authorized = false;
    const checked: string[] = [];
    const review = {
      id: 'request',
      workspaceId: 'w1',
      workspaceName: 'Synthetic team',
      deviceName: 'Pho\u202ene',
      expiresAt: Date.now() + 600_000,
      phase: 'waiting' as const,
    };
    const verified = {
      ...review,
      requestId: 'native-request',
      workspaces: [{ workspaceId: 'w1', name: 'Synthetic team' }],
    };
    const runtime = {
      pendingAutomaticPairing: async () => (authorized ? [] : [checked.length ? verified : review]),
      // The host verifies the request under the entered code; the relay never carries it.
      verifyAutomaticPairingCode: async (id: string, code: string) => {
        if (id !== review.id) throw Error('wrong request');
        checked.push(code);
        return verified;
      },
      approveAutomaticPairing: async (id: string, ids: string[]) => {
        if (id !== review.id || !checked.length) throw Error('approved before the code');
        authorized = true;
        return { workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' })) };
      },
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    const find = (label: string) =>
      [...document.querySelectorAll('button')].find((element) =>
        element.textContent?.includes(label)
      )!;
    try {
      await act(async () =>
        root.render(
          <E2eeAutomaticPairingInbox runtime={runtime}>
            <E2eeDeviceRequestsButton />
          </E2eeAutomaticPairingInbox>
        )
      );
      const codeInput = () =>
        document.querySelector<HTMLInputElement>('[data-testid="e2ee-approval-code"]')!;
      const authorize = () =>
        document.querySelector<HTMLButtonElement>('[data-testid="e2ee-approval-authorize"]');
      const type = (value: string) => typeInto(codeInput(), value);
      expect(codeInput()).not.toBeNull();
      expect(replay()).toBeNull();
      await act(async () =>
        document.querySelector<HTMLElement>('[aria-label="common.close"]')!.click()
      );
      expect(container.textContent).toContain('e2ee.auto.inbox');
      expect(codeInput()).toBeNull();
      // Closed, it waits behind the entry instead of asking again by itself.
      await tick(30_000);
      expect(codeInput()).toBeNull();
      expect(replay()).toBeNull();
      await act(async () => find('e2ee.auto.inbox').click());
      expect(document.body.textContent).toContain('Synthetic team');
      expect(replay()).toBeNull();
      expect(authorize()).toBeNull();
      // A typing mistake is caught by the code's checksum before anything is sent.
      await type(TYPO);
      expect(checked).toEqual([]);
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'e2ee.accountPair.code.'
      );
      expect(codeInput().getAttribute('aria-invalid')).toBe('true');
      await type(CODE);
      expect(checked).toEqual([CODE]);
      expect(document.body.textContent).toContain('"name":"Phone"');
      expect(document.body.textContent).not.toMatch(/\p{Cf}/u);
      expect(authorized).toBe(false);
      await act(async () => authorize()!.click());
      await tick(2000);
      expect(authorized).toBe(true);
      expect(container.textContent).toBe('');
      expect(replay()).toBeNull();
    } finally {
      removeTelemetryScope();
    }
  });
  it('keeps a partly typed approval code across a poll that briefly omits the request', async () => {
    const review = {
      id: 'request',
      workspaceId: 'w1',
      workspaceName: 'Synthetic team',
      deviceName: 'Phone',
      expiresAt: Date.now() + 600_000,
      phase: 'waiting' as const,
    };
    let rows = [review];
    const checked: string[] = [];
    const runtime = {
      pendingAutomaticPairing: async () => rows,
      verifyAutomaticPairingCode: async (_id: string, code: string) => {
        checked.push(code);
        return { ...review, requestId: 'native-request', workspaces: [] };
      },
      approveAutomaticPairing: async (_id: string, ids: readonly string[] = []) => ({
        workspaces: ids.map((workspaceId) => ({ workspaceId, outcome: 'admitted' as const })),
      }),
      declineAutomaticPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
    const codeInput = () =>
      document.querySelector<HTMLInputElement>('[data-testid="e2ee-approval-code"]');
    const type = (value: string) => typeInto(codeInput()!, value);
    await act(async () =>
      root.render(
        <E2eeAutomaticPairingInbox runtime={runtime}>
          <div />
        </E2eeAutomaticPairingInbox>
      )
    );
    const partial = CODE.slice(0, 9);
    await type(partial);
    // One discovery round transiently fails for this request, then it returns.
    rows = [];
    await tick(2000);
    expect(codeInput()).toBeNull();
    rows = [review];
    await tick(2000);
    expect(codeInput()!.value).toBe(partial);
    await type(CODE);
    expect(checked).toEqual([CODE]);
  });

  it('renders unavailable workspaces below the checklist after verifying the pairing code', async () => {
    const review = {
      id: 'request-unavail',
      workspaceId: 'w1',
      workspaceName: 'Synthetic team',
      deviceName: 'Phone',
      expiresAt: Date.now() + 600_000,
      phase: 'waiting' as const,
    };
    const verified = {
      ...review,
      requestId: 'native-request',
      workspaces: [
        { workspaceId: 'w1', name: 'Synthetic team' },
        { workspaceId: 'w2', name: 'Other team' },
      ],
      unavailable: [{ workspaceId: 'w3', name: 'Unavailable team' }],
    };
    let done = false;
    const runtime = {
      pendingAutomaticPairing: async () => [done ? verified : review],
      verifyAutomaticPairingCode: async () => {
        done = true;
        return verified;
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
    const input = document.querySelector<HTMLInputElement>('[data-testid="e2ee-approval-code"]')!;
    await typeInto(input, CODE);
    const list = document.querySelector('[data-testid="e2ee-approval-workspaces"]');
    const note = document.querySelector('[data-testid="e2ee-approval-unavailable"]');
    expect(list).not.toBeNull();
    expect(note).not.toBeNull();
    expect(note!.textContent).toBe('e2ee.letIn.unavailable {"count":1}');
    expect(list!.compareDocumentPosition(note!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('resets pairing inbox requests and open approval dialog when accountKey changes without remounting children', async () => {
    let childMounts = 0;
    let childUnmounts = 0;
    let observedCount = -1;
    function ChildConsumer() {
      const ui = useE2eeDeviceRequests();
      observedCount = ui?.count ?? -1;
      useEffect(() => {
        childMounts += 1;
        return () => {
          childUnmounts += 1;
        };
      }, []);
      return <span data-testid="inbox-count">{ui?.count ?? -1}</span>;
    }

    const reviewA = {
      id: 'req-account-a',
      workspaceId: 'w-a',
      workspaceName: 'Vault A',
      deviceName: 'Alice Laptop',
      expiresAt: Date.now() + 600_000,
      phase: 'waiting' as const,
    };
    let resolveLatePollA!: (rows: (typeof reviewA)[]) => void;
    let pollCallsA = 0;
    // Partial runtime fixture exercising only the automatic-pairing inbox surface.
    const runtimeA = {
      pendingAutomaticPairing: vi.fn(async () => {
        pollCallsA += 1;
        if (pollCallsA === 1) return [reviewA];
        return new Promise<(typeof reviewA)[]>((resolve) => {
          resolveLatePollA = resolve;
        });
      }),
      subscribeAutomaticPairing: (onChange: () => void) => {
        triggerPollA = onChange;
        return () => {};
      },
    } as unknown as E2eeWorkspaceRuntime;
    let triggerPollA: (() => void) | undefined;
    // Partial runtime fixture for the switched-to account with no pending requests.
    const runtimeB = {
      pendingAutomaticPairing: vi.fn(async () => []),
    } as unknown as E2eeWorkspaceRuntime;

    await act(async () =>
      root.render(
        <E2eeAutomaticPairingInbox accountKey="user-a" runtime={runtimeA}>
          <ChildConsumer />
        </E2eeAutomaticPairingInbox>
      )
    );
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);
    expect(observedCount).toBe(1);
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).not.toBeNull();

    // Start a second poll for user-a that will resolve only after switching to user-b.
    await act(async () => {
      triggerPollA?.();
    });

    await act(async () =>
      root.render(
        <E2eeAutomaticPairingInbox accountKey="user-b" runtime={runtimeB}>
          <ChildConsumer />
        </E2eeAutomaticPairingInbox>
      )
    );
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);
    expect(observedCount).toBe(0);
    expect(container.querySelector('[data-testid="inbox-count"]')?.textContent).toBe('0');
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).toBeNull();

    // Late poll from user-a must not leak into user-b.
    await act(async () => {
      resolveLatePollA?.([reviewA]);
      await Promise.resolve();
    });
    expect(observedCount).toBe(0);
    expect(document.querySelector('[data-testid="e2ee-approval-code"]')).toBeNull();
  });

  it('falls back to execCommand copy and shows manual copy hint when every clipboard path fails', async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('insecure context')) },
    });
    const execCommand = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });
    try {
      await act(async () => root.render(<CopyCodeButton value={CODE} />));
      await act(async () => container.querySelector('button')!.click());
      expect(container.textContent).toContain('e2ee.accountPair.copied');
      expect(container.textContent).not.toContain('e2ee.accountPair.copyFailed');

      await act(async () => container.querySelector('button')!.click());
      expect(container.textContent).toContain('e2ee.accountPair.copyFailed');
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (originalExecCommand) Object.defineProperty(document, 'execCommand', originalExecCommand);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });
});

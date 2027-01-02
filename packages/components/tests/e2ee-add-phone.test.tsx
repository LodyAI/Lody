// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, getDefaultStore, Provider } from 'jotai';
import type {
  E2eeAccountPairingApproval,
  E2eeAccountPairingRequestState,
  E2eeAutomaticPairingReview,
  E2eeAutomaticPairingState,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Toast } from '@lody/ui';
import { browserOnlineAtom } from '../src/atoms/control-connection';
import { runtimeAtom } from '../src/atoms/runtime';
import { E2eeDeviceRequestNotice } from '../src/components/e2ee-device-request-notice';
import { formatE2eeApprovalTime } from '../src/components/e2ee/e2ee-device-note';
import { E2eeAutomaticPairingPage } from '../src/components/pages/e2ee-automatic-pairing';
import { E2eeAutomaticPairingInbox } from '../src/components/pages/e2ee-automatic-pairing-inbox';
import { useE2eeDeviceRequests } from '../src/components/pages/e2ee-device-requests';
import { getDownloadPageUrl } from '../src/lib/lody-urls';
import { pairingLookupId } from '../src/lib/pairing-lookup-id';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { fadeOutCopy } from '../src/lib/fade-out-copy';
import {
  installWorkspaceTelemetryScope,
  postHogPrivacy,
  setTelemetryRouteTarget,
} from '../src/lib/posthog-privacy';
import { toastManager } from '../src/lib/toast';
import {
  approverHost,
  CODE,
  NOW,
  OLD_CODE,
  preview,
  TYPO,
  typeInto,
} from './e2ee-account-pairing-test-helpers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));
const qr = vi.hoisted(() => ({
  payload: null as string | null,
  /** The running camera's decode callback; null while no camera runs. */
  scan: null as ((text: string) => void) | null,
}));
vi.mock('../src/components/pages/e2ee-ledger-verification', async () => {
  const { useEffect } = await import('react');
  return {
    LedgerQrCode: (props: { payload: string }) => {
      qr.payload = props.payload;
      return <i data-testid="qr" />;
    },
    useQrCamera: (active: boolean, onCode: (text: string) => void) => {
      useEffect(() => {
        qr.scan = active ? onCode : null;
        return () => {
          qr.scan = null;
        };
      });
      return { video: { current: null }, state: active ? 'scanning' : 'idle' };
    },
  };
});

const payload = (code: string) => `lody://pair/${code.replace(/-/g, '')}`;
const PAYLOAD = payload(CODE);
const LOOKUP = pairingLookupId(CODE)!;
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  qr.payload = null;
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
const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) =>
  act(async () => {
    const element = find(id);
    if (!element) throw new Error(`missing ${id}`);
    element.click();
  });
const tick = async (ms = 3000) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
const render = async (node: ReactNode) => act(async () => root.render(node));
const refusal = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code });

/** What the menus and Home show of the account's device requests. */
function Home() {
  const requests = useE2eeDeviceRequests();
  return (
    <>
      <output data-testid="waiting">{requests?.count}</output>
      <button data-testid="devices" onClick={requests?.review} />
      <button data-testid="add-phone" onClick={requests?.addPhone} />
      <E2eeDeviceRequestNotice>
        <i data-testid="next-card" />
      </E2eeDeviceRequestNotice>
    </>
  );
}
/** A device in use, with its inbox. */
const device = (runtime: object, handheld = false) => {
  const Layout = handheld ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  return (
    <Layout force>
      <Toast.Provider manager={toastManager} timeout={0} />
      <E2eeAutomaticPairingInbox
        runtime={runtime as E2eeWorkspaceRuntime}
        email="lin@example.com"
        opens={[{ workspaceId: 'w1', name: 'Alpha' }]}
      >
        <Home />
      </E2eeAutomaticPairingInbox>
    </Layout>
  );
};
const body = () => document.body.textContent ?? '';
const phase = () => find('e2ee-add-phone-dialog')?.dataset.phase;
const pairingWindow = () => find('e2ee-add-phone-dialog') ?? find('e2ee-device-dialog');
const close = () =>
  act(async () =>
    pairingWindow()!.querySelector<HTMLElement>('[aria-label="common.close"]')!.click()
  );

describe('a device in use: add a phone', () => {
  const show = async (host: ReturnType<typeof approverHost>) => {
    await render(device(host.runtime));
    await click('add-phone');
    // No phone is known here, so it starts with getting Lody.
    await click('e2ee-add-phone-has-lody');
    await tick(0);
  };

  it('shows a code, then signs only after Allow and only for the ticked workspaces', async () => {
    const host = approverHost();
    host.request = null;
    await show(host);
    expect(phase()).toBe('showing');
    expect(qr.payload).toBe(PAYLOAD);
    await tick();
    expect(phase()).toBe('showing');
    host.request = preview;
    await tick();
    expect(phase()).toBe('confirm');
    expect(find('e2ee-add-phone-device')!.textContent).toContain('Synthetic phone');
    expect(find('qr')).toBeNull();
    await tick(60_000);
    expect(host.approved).toEqual([]);
    const beta = document.querySelector<HTMLElement>('[data-workspace-id="w2"]')!;
    expect(beta.getAttribute('aria-checked')).toBe('true');
    const allow = find('e2ee-add-phone-allow')!;
    expect(allow.textContent).toBe('e2ee.letIn.allowSeveral {"count":2}');
    await act(async () => beta.click());
    expect(allow.textContent).toBe('e2ee.letIn.allowOne {"workspace":"Alpha"}');
    await click('e2ee-add-phone-allow');
    expect(host.approved).toEqual([['w1']]);
    // The keys are there: the window closes itself and says what the phone opens now.
    expect(pairingWindow()).toBeNull();
    expect(body()).toContain('e2ee.letIn.done {"name":"Synthetic phone","workspaces":"Alpha"}');
    await tick();
    expect(host.declined).toEqual([]);
  });

  it('starts with the code where a phone is known, by the notes of the account’s own devices', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
    });
    vi.setSystemTime(NOW);
    const own = { self: false, key: 'b', kind: 'personal', cryptoUserId: 'lin', machineId: null };
    for (const [owner, first] of [
      ['lin', 'showing'],
      ['someone else', undefined],
    ] as const) {
      const host = approverHost();
      host.request = null;
      const store = createStore();
      // Partial runtime: the open workspace and the notes in it.
      const workspace = {
        workspaceId: 'w1',
        contentMode: 'e2ee',
        repo: {
          openFlockDoc: async () => ({
            flock: {
              scan: () => [
                { key: ['self', '2b'.repeat(32)], value: { v: 1, label: 'iPhone 14 · iOS 26.1' } },
              ],
              subscribe: () => () => {},
            },
            joinRoom: () => new Promise(() => {}),
          }),
        },
      };
      store.set(runtimeAtom, workspace as never);
      const devices = [
        { ...own, self: true, deviceId: '1a'.repeat(32) },
        { ...own, cryptoUserId: owner, deviceId: '2b'.repeat(32) },
      ];
      const managementState = (workspaceId: string) =>
        workspaceId === 'w1' ? Promise.resolve({ devices }) : new Promise(() => {});
      await render(
        <Provider key={owner} store={store}>
          {device({ ...host.runtime, managementState }, true)}
        </Provider>
      );
      await click('add-phone');
      await tick(0);
      expect(phase()).toBe(first);
      expect(find('e2ee-add-phone-has-lody') === null).toBe(first !== undefined);
      await click('e2ee-paste-from-app');
      expect(find('e2ee-approval-code')).not.toBeNull();
      expect(find('e2ee-add-phone-qr')).toBeNull();
      // The next workspace to open answers for itself, once its own ledger is read.
      await close();
      await act(async () => store.set(runtimeAtom, { ...workspace, workspaceId: 'w2' } as never));
      await click('add-phone');
      await tick(0);
      expect(phase()).toBeUndefined();
      expect(find('e2ee-add-phone-has-lody')).toBeNull();
      // A ledger that never answers must not hold up the window.
      await tick(5_000);
      expect(find('e2ee-add-phone-has-lody')).not.toBeNull();
    }
  });

  it('replaces a code nobody used before it stops working, and still asks about a phone that was late', async () => {
    const host = approverHost();
    const second = CODE.replace('50M6', '60M6');
    const codes = [CODE, second];
    let late = false;
    host.runtime.accountPairingCode = async () => ({
      pairingString: codes.shift()!,
      expiresAt: Date.now() + 600_000,
    });
    host.runtime.inspectAccountPairing = async (code) =>
      late && code === CODE ? { ...preview, requestId: 'late' } : null;
    await show(host);
    await tick(530_000);
    expect(qr.payload).toBe(PAYLOAD);
    await tick(12_000);
    expect(phase()).toBe('showing');
    expect(qr.payload).toBe(PAYLOAD.replace('50M6', '60M6'));
    // Somebody was still typing the first code when it was replaced.
    await tick(20_000);
    late = true;
    await tick(20_000);
    expect(phase()).toBe('confirm');
    expect(host.declined).toEqual([]);
    await click('e2ee-add-phone-allow');
    expect(host.approved).toHaveLength(1);
  });

  it('shows what the phone says it is and when it asked, and notes exactly that on Allow', async () => {
    const host = approverHost();
    const [alpha, beta] = preview.workspaces;
    host.request = {
      ...preview,
      deviceName: 'iPhone 16 Pro‮ · iOS 26.1\n',
      approximateLocation: 'Shanghai',
      workspaces: [
        { ...alpha!, deviceId: 'a1'.repeat(32) },
        { ...beta!, deviceId: 'b2'.repeat(32), admitted: true },
      ],
    };
    await show(host);
    await tick();
    const details = find('e2ee-add-phone-device')!;
    expect(details.textContent).toContain('e2ee.letIn.nameSource');
    expect(details.textContent).toContain('"name":"iPhone 16 Pro · iOS 26.1"');
    expect(details.textContent).toContain('"place":"Shanghai"');
    expect(details.textContent).toContain('time.ago.justNow');
    expect(details.textContent).toContain(formatE2eeApprovalTime(preview.expiresAt, 'en'));
    expect(host.approved).toEqual([]);
    expect(localStorage).toHaveLength(0);
    const allowedAt = Date.now();
    await click('e2ee-add-phone-allow');
    const notes = () =>
      Object.entries({ ...localStorage })
        .filter(([key]) => key.startsWith('lody-e2ee-device-note-draft:'))
        .map(([key, value]) => [key, JSON.parse(String(value))]);
    expect(notes()).toEqual([
      [
        expect.stringContaining('a1'.repeat(32)),
        { label: 'iPhone 16 Pro · iOS 26.1', at: allowedAt },
      ],
    ]);
  });

  it('keeps the first approval time when only delivery is retried', async () => {
    const host = approverHost();
    host.request = {
      ...preview,
      workspaces: preview.workspaces.map((item, index) => ({
        ...item,
        deviceId: ['a1', 'b2', 'c3'][index]!.repeat(32),
      })),
    };
    const approve = host.runtime.approveAccountPairing!;
    let outcome = 'not-admitted' as 'not-admitted' | 'awaiting-delivery';
    host.runtime.approveAccountPairing = async (input) => {
      const result = await approve(input);
      return {
        workspaces: result.workspaces.map((item, index) =>
          index === 1 ? { ...item, outcome } : { ...item, outcome: 'awaiting-delivery' as const }
        ),
      };
    };
    const times = () =>
      Object.keys({ ...localStorage })
        .filter((key) => key.startsWith('lody-e2ee-device-note-draft:'))
        .sort()
        .map((key) => JSON.parse(localStorage.getItem(key)!).at);
    await show(host);
    await tick();
    const first = Date.now();
    await click('e2ee-add-phone-allow');
    expect(times()).toEqual([first, first]);
    expect(body()).toContain(
      'e2ee.letIn.partial.summary {"name":"Synthetic phone","count":2,"total":2}'
    );
    expect(pairingWindow()!.querySelector('[data-outcome="not-admitted"]')?.textContent).toBe(
      'Betae2ee.letIn.partial.notYet'
    );
    await tick(60_000);
    outcome = 'awaiting-delivery';
    const second = Date.now();
    await click('e2ee-add-phone-retry');
    expect(times()).toEqual([first, second]);
    await tick(60_000);
    await click('e2ee-add-phone-retry');
    expect(times()).toEqual([first, second]);
  });

  it('stays open on the workspace whose keys did not get there, and tries again', async () => {
    const host = approverHost();
    const approve = host.runtime.approveAccountPairing!;
    await show(host);
    await tick();
    await click('e2ee-add-phone-allow');
    expect(phase()).toBe('partial');
    expect(body()).toContain(
      'e2ee.letIn.partial.summary {"name":"Synthetic phone","count":1,"total":2}'
    );
    expect(Array.from(pairingWindow()!.querySelectorAll('li'), (row) => row.textContent)).toEqual([
      'Betae2ee.letIn.partial.pending',
      'Alphae2ee.letIn.partial.approved',
    ]);
    expect(body()).not.toContain('e2ee.letIn.done');
    host.runtime.approveAccountPairing = async (input) => ({
      workspaces: (await approve(input)).workspaces.map((item) => ({
        ...item,
        outcome: 'admitted' as const,
      })),
    });
    await click('e2ee-add-phone-retry');
    expect(host.approved).toEqual([
      ['w1', 'w2'],
      ['w1', 'w2'],
    ]);
    expect(phase()).toBeUndefined();
    expect(body()).toContain('"workspaces":"Alpha and Beta"');
  });

  it('refuses the phone on request, signs nothing, and shows a new code if it was a slip', async () => {
    const host = approverHost();
    await show(host);
    await tick();
    host.request = null;
    await click('e2ee-add-phone-refuse');
    expect(phase()).toBe('declined');
    expect(body()).toContain('e2ee.letIn.refused.text {"email":"lin@example.com"}');
    expect(host.declined).toEqual(['request-1']);
    await click('e2ee-let-in-again');
    await tick(0);
    expect(phase()).toBe('showing');
    expect(host.approved).toEqual([]);
  });

  it('closing cancels the offer: a phone that answered it is refused, also unseen', async () => {
    const host = approverHost();
    await show(host);
    expect(phase()).toBe('showing');
    await close();
    await tick();
    expect(host.declined).toEqual(['request-1']);
    const inspected = host.inspected.length;
    await tick(30_000);
    expect(host.inspected).toHaveLength(inspected);
    expect(host.approved).toEqual([]);
  });

  it('keeps a phone that was asked about waiting on Home when the question is closed', async () => {
    const host = approverHost();
    host.request = { ...preview, workspaces: [preview.workspaces[0]!] };
    await show(host);
    await tick();
    expect(find('next-card')).not.toBeNull();
    await close();
    await tick(30_000);
    // It never opens by itself again, and nothing was answered for the person.
    expect(phase()).toBeUndefined();
    expect([...host.approved, ...host.declined]).toEqual([]);
    expect(find('waiting')!.textContent).toBe('1');
    expect(find('next-card')).toBeNull();
    expect(find('e2ee-device-request-notice')!.textContent).toContain(
      'e2ee.letIn.waiting {"name":"Synthetic phone"}'
    );
    await click('e2ee-device-request-review');
    expect(phase()).toBe('confirm');
    await click('e2ee-add-phone-allow');
    expect(host.approved).toEqual([['w1']]);
    expect(find('waiting')!.textContent).toBe('0');
    expect(find('next-card')).not.toBeNull();
  });

  it('an account change ends the offer: the old code is refused and cannot be allowed', async () => {
    const before = approverHost();
    await show(before);
    await tick();
    expect(phase()).toBe('confirm');
    const after = approverHost();
    after.request = null;
    await render(device(after.runtime));
    await tick(0);
    expect(before.declined).toEqual(['request-1']);
    expect(find('e2ee-add-phone-allow')).toBeNull();
    expect(find('waiting')!.textContent).toBe('0');
    const inspected = before.inspected.length;
    await tick(30_000);
    expect(before.inspected).toHaveLength(inspected);
    expect([...before.approved, ...after.approved]).toEqual([]);
  });

  it('stops asking once the phone cancelled, but not while reads fail', async () => {
    const host = approverHost();
    await show(host);
    await tick();
    host.failure = new TypeError('Failed to fetch');
    await tick();
    expect(phase()).toBe('confirm');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    host.failure = null;
    host.request = null;
    await tick();
    expect(phase()).toBe('ended');
    expect(document.body.textContent).toContain('e2ee.addPhone.ended.cancelled');
    expect(host.approved).toEqual([]);
  });

  it('repeats a refusal that did not get through, and no longer offers Allow', async () => {
    const host = approverHost();
    const decline = host.runtime.declineAccountPairing!;
    host.runtime.declineAccountPairing = async () => {
      throw new TypeError('Failed to fetch');
    };
    await show(host);
    await tick();
    await click('e2ee-add-phone-refuse');
    expect(phase()).toBe('confirm');
    expect(find('e2ee-add-phone-allow')!.hasAttribute('disabled')).toBe(true);
    // The host already counts the code as refused; reading it must not end the screen.
    host.failure = refusal('pairing-used');
    await tick();
    expect(phase()).toBe('confirm');
    host.runtime.declineAccountPairing = decline;
    await click('e2ee-add-phone-refuse');
    expect(phase()).toBe('declined');
    expect(host.declined).toEqual(['request-1']);
  });

  it('says a phone was already allowed when Refuse follows an Allow whose answer was lost', async () => {
    const host = approverHost();
    host.runtime.approveAccountPairing = async () => {
      throw new TypeError('Failed to fetch');
    };
    host.runtime.declineAccountPairing = async () => {
      throw refusal('pairing-used');
    };
    await show(host);
    await tick();
    await click('e2ee-add-phone-allow');
    expect(phase()).toBe('confirm');
    await click('e2ee-add-phone-refuse');
    expect(phase()).toBe('ended');
    expect(document.body.textContent).toContain('e2ee.letIn.alreadyAllowed');
  });

  it('ends on reuse, on an unverifiable request and at the deadline of a request, then offers a new code', async () => {
    const host = approverHost();
    host.request = null;
    host.runtime.accountPairingCode = async () => ({
      pairingString: CODE,
      expiresAt: Date.now() + 600_000,
    });
    await show(host);
    for (const [code, copy] of [
      ['pairing-used', 'e2ee.addPhone.ended.expired'],
      // Bytes that fail verification. Another account's request never gets this far: the
      // service returns nothing for it, so this screen keeps showing its code.
      ['pairing-tampered', 'e2ee.addPhone.ended.tampered'],
    ] as const) {
      host.failure = refusal(code);
      await tick();
      expect(phase()).toBe('ended');
      expect(document.body.textContent).toContain(copy);
      expect(find('e2ee-add-phone-device')).toBeNull();
      host.failure = null;
      await click('e2ee-add-phone-new-code');
      expect(phase()).toBe('showing');
    }
    host.request = preview;
    await tick();
    expect(phase()).toBe('confirm');
    await tick(601_000);
    expect(phase()).toBe('ended');
    expect(find('qr')).toBeNull();
    expect(host.approved).toEqual([]);
  });

  it('keeps the code while a read fails for connection reasons', async () => {
    const host = approverHost();
    host.failure = new TypeError('Failed to fetch');
    await show(host);
    await tick();
    expect(phase()).toBe('showing');
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    host.failure = null;
    await tick();
    expect(phase()).toBe('confirm');
  });

  it('gives up on a code that is not coming, and offers another try', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
    });
    vi.setSystemTime(NOW);
    const host = approverHost();
    host.runtime.accountPairingCode = () => new Promise(() => {});
    await show(host);
    expect(phase()).toBe('creating');
    await tick(15_000);
    expect(phase()).toBe('ended');
    expect(find('e2ee-add-phone-new-code')).not.toBeNull();
  });

  it('pauses telemetry and recording while the code or scanner is on screen', async () => {
    const uninstall = installWorkspaceTelemetryScope(() => 'workspace');
    setTelemetryRouteTarget('workspace', true);
    try {
      expect(postHogPrivacy.isAllowed()).toBe(true);
      await show(approverHost());
      expect(postHogPrivacy.isAllowed()).toBe(false);
      await render(null);
      expect(postHogPrivacy.isAllowed()).toBe(true);
      await render(newPhone(phoneHost()));
      await click('e2ee-scan-join');
      expect(postHogPrivacy.isAllowed()).toBe(false);
      await render(null);
      expect(postHogPrivacy.isAllowed()).toBe(true);
      // A code that is fading out may still show it after its own surface is gone.
      const copy = document.createElement('div');
      const fade: { onfinish?: () => void } = {};
      Object.assign(copy, { animate: () => fade });
      fadeOutCopy(container, copy, container);
      expect(postHogPrivacy.isAllowed()).toBe(false);
      fade.onfinish?.();
      expect(copy.isConnected).toBe(false);
      expect(postHogPrivacy.isAllowed()).toBe(true);
    } finally {
      setTelemetryRouteTarget(null, false);
      uninstall();
    }
  });
});

/** A new phone's host. Like the portable host it keeps the request it announced, and the last
 * one under a code from another screen. */
function phoneHost() {
  const host = {
    state: null as E2eeAccountPairingRequestState | null,
    announced: null as E2eeAutomaticPairingState | null,
    failure: null as Error | null,
    submitted: [] as unknown[],
    cancelled: [] as unknown[],
    withdrawn: [] as string[],
    started: 0,
    set(patch: Partial<E2eeAccountPairingRequestState>) {
      host.state = { ...host.state!, ...patch };
    },
    runtime: {} as E2eeWorkspaceRuntime,
  };
  /** A device has one request at a time, whichever screen shows its code. */
  const open = (direction: E2eeAccountPairingRequestState['direction'], code: string) =>
    (host.state = {
      lookupId: pairingLookupId(code)!,
      direction,
      pairingString: direction === 'requester-shows' ? code : null,
      expiresAt: Date.now() + 600_000,
      status: 'waiting',
      workspaces: [
        { workspaceId: 'w1', name: 'Alpha', state: 'pending', approval: 'waiting' },
        { workspaceId: 'w2', name: 'Beta', state: 'pending', approval: 'waiting' },
      ],
    });
  host.runtime = {
    requestAccountPairing: async (input: { pairingString: string }) => {
      host.submitted.push(input);
      if (host.failure) throw host.failure;
      return open('approver-shows', input.pairingString);
    },
    accountPairingRequest: async () => host.state,
    cancelAccountPairing: async (input: { expectedLookupId: string }) => {
      host.cancelled.push(input);
      // The real host keeps a cancelled request and reports it as expired.
      if (host.state?.lookupId === input.expectedLookupId) host.set({ status: 'expired' });
    },
    cancelAutomaticPairing: async (id: string) => {
      host.withdrawn.push(id);
      host.announced = null;
      if (host.state?.direction === 'requester-shows') host.set({ status: 'expired' });
    },
    automaticPairingState: async () => host.announced,
    restartAutomaticPairing: async () => {
      throw new Error('only the person ends an earlier request');
    },
    startAutomaticPairing: async () => {
      if (host.state?.status === 'waiting') throw refusal('pairing-elsewhere');
      host.started++;
      open('requester-shows', CODE);
      host.announced = {
        id: `own-${host.started}`,
        workspaceId: 'w1',
        workspaceName: 'Alpha',
        deviceName: 'Phone',
        pairingString: CODE,
        phase: 'waiting',
        expiresAt: Date.now() + 600_000,
      };
      return host.announced;
    },
  } as unknown as E2eeWorkspaceRuntime;
  return host;
}
const newPhone = (
  host: ReturnType<typeof phoneHost>,
  on: { joined?: () => void; back?: () => void } = {}
) => (
  <ForceMobileLayoutProvider force>
    <E2eeAutomaticPairingPage
      runtime={host.runtime}
      workspaceId="w1"
      onJoined={on.joined ?? (() => {})}
      onBack={on.back ?? (() => {})}
    />
  </ForceMobileLayoutProvider>
);

describe('a new phone: the code on the other screen', () => {
  const step = () => find('e2ee-pairing-step')?.dataset.step;
  const back = async () => {
    await click('e2ee-pairing-back');
    await tick(0);
  };
  const show = async (...page: Parameters<typeof newPhone>) => {
    await render(newPhone(...page));
    await tick(0);
  };
  const scan = async (value = PAYLOAD) => {
    await act(async () => qr.scan!(value));
    await tick(0);
  };
  /** From the first step to the camera, and what it reads. */
  const openCamera = async () => {
    await click('e2ee-scan-join');
    await tick(0);
  };
  const type = async (value: string) => {
    await typeInto(find('e2ee-scan-join-code') as HTMLInputElement, value);
    await tick(0);
  };
  const alert = () => document.querySelector('[role="alert"]')?.textContent;
  const row = (
    id: 'w1' | 'w2',
    state: 'pending' | 'joined',
    approval: 'waiting' | 'approved' | 'omitted'
  ) => ({ workspaceId: id, name: id === 'w1' ? 'Alpha' : 'Beta', state, approval });

  it('offers the app’s code directly for its own browser, without replacing the request or scanning', async () => {
    vi.stubGlobal('__LODY_NATIVE__', true);
    try {
      const host = phoneHost();
      await show(host);
      await click('e2ee-opens-in-browser');
      expect(find('e2ee-auto-pair-code')?.textContent).toBe(CODE);
      expect(find('e2ee-auto-pair-qr')).toBeNull();
      await back();
      expect(step()).toBe('start');
      await click('e2ee-open-here-stuck');
      await click('e2ee-opens-in-browser');
      expect(find('e2ee-auto-pair-code')?.textContent).toBe(CODE);
      expect(host.withdrawn).toEqual([]);
      expect(qr.scan).toBeNull();

      host.set({ status: 'declined' });
      host.announced = { ...host.announced!, phase: 'declined', pairingString: null };
      await tick();
      expect(step()).toBe('declined');
      expect(find('e2ee-scan-join')).toBeNull();
      expect(find('e2ee-auto-pair-code')).toBeNull();
      expect(host.announced.phase).toBe('declined');
      await click('e2ee-start-again');
      await tick();
      expect(step()).toBe('browser');
      expect(find('e2ee-auto-pair-code')?.textContent).toBe(CODE);
      expect(host.announced.phase).toBe('waiting');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('submits the scanned code once in place of its own request, says to press Allow, and joins only once approved', async () => {
    const host = phoneHost();
    let joined = 0;
    await show(host, { joined: () => joined++ });
    expect(host.started).toBe(1);
    await openCamera();
    await scan();
    expect(host.submitted).toEqual([{ pairingString: PAYLOAD }]);
    expect(host.withdrawn).toEqual(['w1']);
    expect(step()).toBe('allow');
    expect(qr.scan).toBeNull();
    await tick(30_000);
    expect(step()).toBe('allow');
    host.set({ workspaces: [row('w1', 'pending', 'approved'), row('w2', 'pending', 'omitted')] });
    await tick();
    expect(step()).toBe('keys');
    expect(joined).toBe(0);
    host.set({ workspaces: [row('w1', 'joined', 'approved'), row('w2', 'pending', 'omitted')] });
    await tick();
    expect(joined).toBe(1);
    expect(step()).toBe('keys');
    // What was left out would keep the request open until it expires.
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
    await tick(30_000);
    expect(host.started).toBe(1);
    expect(joined).toBe(1);
  });

  it('learns of the answer from the relay before its next poll, and stops listening once it is in', async () => {
    const host = phoneHost();
    const hints = new Map<string, () => void>();
    host.runtime.subscribeAccountPairingRequest = (id, changed) => {
      hints.set(id, changed);
      return () => hints.delete(id);
    };
    let joined = 0;
    await show(host, { joined: () => joined++ });
    await openCamera();
    await scan();
    expect([...hints.keys()]).toEqual([LOOKUP]);
    host.set({ status: 'joined', workspaces: [row('w1', 'joined', 'approved')] });
    await act(async () => hints.get(LOOKUP)!());
    expect(joined).toBe(1);
    expect(hints.size).toBe(0);
  });

  it('says that it is offline instead of waiting in silence, and goes on by itself', async () => {
    const store = getDefaultStore();
    await show(phoneHost());
    try {
      await act(async () => store.set(browserOnlineAtom, false));
      expect(step()).toBe('offline');
    } finally {
      await act(async () => store.set(browserOnlineAtom, true));
    }
    expect(step()).toBe('start');
  });

  it('enters without waiting for another workspace whose keys never come', async () => {
    const host = phoneHost();
    let joined = 0;
    await show(host, { joined: () => joined++ });
    await openCamera();
    await scan();
    host.set({ workspaces: [row('w1', 'joined', 'approved'), row('w2', 'pending', 'approved')] });
    // It holds the workspace back for a moment only, so that both open together.
    await tick();
    expect(joined).toBe(0);
    await tick();
    await tick();
    expect(joined).toBe(1);
    // The other one can still arrive.
    expect(host.cancelled).toEqual([]);
  });

  it('says which workspace opened instead when this one was left out, and asks again for it', async () => {
    const host = phoneHost();
    let joined = 0;
    await show(host, { joined: () => joined++ });
    await openCamera();
    await scan();
    host.set({
      status: 'joined',
      workspaces: [row('w1', 'pending', 'omitted'), row('w2', 'joined', 'approved')],
    });
    await tick();
    expect(step()).toBe('left-out');
    expect(body()).toContain(
      'e2ee.openHere.leftOut.title {"count":1,"opened":"Beta","workspace":"Alpha"}'
    );
    expect(joined).toBe(0);
    await click('e2ee-ask-again');
    await tick();
    expect(step()).toBe('start');
    expect(host.started).toBe(2);
  });

  it('goes back to the code that a refusal needs, and announces itself only on request', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    await scan();
    host.set({ status: 'declined' });
    await tick();
    expect(step()).toBe('declined');
    await click('e2ee-scan-join');
    expect(step()).toBe('scan');
    expect(qr.scan).not.toBeNull();
    await scan(payload(OLD_CODE));
    host.set({ status: 'declined' });
    await tick();
    // The device that just refused would ask again by itself.
    expect(host.started).toBe(1);
    await click('e2ee-start-again');
    await tick();
    expect(step()).toBe('start');
    expect(host.started).toBe(2);
  });

  it('says that nobody answered in time instead of blaming the code, and starts over', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    await scan();
    host.set({ status: 'expired' });
    await tick();
    expect(step()).toBe('expired');
    expect(body()).toContain('e2ee.openHere.expired.text');
    await click('e2ee-start-again');
    await tick();
    expect(step()).toBe('start');
    expect(host.started).toBe(2);
    // Somebody did press Allow, and only the keys never came.
    await openCamera();
    await scan();
    host.set({ status: 'expired', workspaces: [row('w1', 'pending', 'approved')] });
    await tick();
    expect(step()).toBe('expired');
    expect(body()).not.toContain('e2ee.openHere.expired.text');
  });

  it('answers an outdated Lody with the update', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    await scan();
    host.set({ status: 'upgrade-required' });
    await tick();
    expect(step()).toBe('update');
    expect(body()).toContain('common.refresh');
    expect(find('e2ee-scan-join')).toBeNull();
  });

  it('can be left while the code is on its way', async () => {
    const host = phoneHost();
    host.runtime.requestAccountPairing = () => new Promise(() => {});
    await show(host);
    await openCamera();
    await scan();
    expect(body()).toContain('e2ee.letIn.checking');
    await back();
    expect(step()).toBe('start');
    await openCamera();
    expect(qr.scan).not.toBeNull();
    expect(body()).not.toContain('e2ee.letIn.checking');
    // No code there: how to make it appear, as from the first step.
    await click('e2ee-scan-join-stuck');
    expect(step()).toBe('guide');
    expect(qr.scan).toBeNull();
    await back();
    expect(step()).toBe('start');
  });

  it('answers a code that is not for this with the camera still on, and sends nothing', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    await scan('https://example.invalid/not-a-pairing-code');
    expect(alert()).toBe('e2ee.letIn.notLody.computer');
    // The code “Add a phone” shows first looks right, and leads nowhere here.
    for (const url of [
      'https://lody.ai/download',
      getDownloadPageUrl('en'),
      getDownloadPageUrl('zh_CN'),
    ]) {
      await scan(url);
      expect(alert()).toBe('e2ee.openHere.code.install');
    }
    await scan(payload(TYPO));
    expect(alert()).toBe('e2ee.letIn.notLody.computer');
    expect(host.submitted).toEqual([]);
    expect(qr.scan).not.toBeNull();
  });

  it('explains a used code, and resends the same code after an outage', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    host.failure = refusal('pairing-used');
    await scan();
    expect(alert()).toBe('e2ee.openHere.code.deadScan {"workspace":"Alpha"}');
    expect(find('e2ee-scan-join-retry')).toBeNull();
    // The camera sees the same code many times a second.
    await scan();
    expect(host.submitted).toHaveLength(1);
    host.failure = new TypeError('Failed to fetch');
    await scan(payload(OLD_CODE));
    host.failure = null;
    await click('e2ee-scan-join-retry');
    await tick(0);
    expect(step()).toBe('allow');
    expect(host.submitted).toHaveLength(3);
    expect(host.submitted[2]).toEqual(host.submitted[1]);
  });

  it('takes the typed code, and every Back leads to the step before', async () => {
    const host = phoneHost();
    let left = 0;
    await show(host, { back: () => left++ });
    await openCamera();
    await click('e2ee-scan-join-type');
    expect(step()).toBe('type');
    await type(TYPO);
    expect(alert()).toBe('e2ee.accountPair.code.checksum');
    expect(host.submitted).toEqual([]);
    host.failure = refusal('pairing-expired');
    await type(OLD_CODE);
    expect(alert()).toBe('e2ee.openHere.code.deadType {"workspace":"Alpha"}');
    host.failure = null;
    await type(CODE);
    expect(host.submitted).toEqual([{ pairingString: OLD_CODE }, { pairingString: CODE }]);
    expect(step()).toBe('allow');
    await click('e2ee-press-allow-nothing');
    expect(step()).toBe('question');
    const seen: (string | undefined)[] = [];
    for (let presses = 0; presses < 5; presses++) {
      seen.push(step());
      await back();
    }
    expect(seen).toEqual(['question', 'allow', 'type', 'scan', 'start']);
    expect(left).toBe(1);
    // Neither code goes on asking, and the other devices hear of this phone again.
    expect(host.cancelled).toEqual([
      { expectedLookupId: pairingLookupId(OLD_CODE) },
      { expectedLookupId: LOOKUP },
    ]);
    expect(host.announced?.phase).toBe('waiting');
  });

  it('never says that an unanswered code expired, and offers a new one only as help', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
    });
    vi.setSystemTime(NOW);
    const host = phoneHost();
    await show(host);
    await openCamera();
    await scan();
    expect(step()).toBe('allow');
    const asked = find('e2ee-press-allow')!.innerHTML;
    for (let waited = 0; waited < 60_000; waited += 3000) await tick();
    expect(step()).toBe('allow');
    expect(find('e2ee-press-allow')!.innerHTML).toBe(asked);
    expect(host.cancelled).toEqual([]);
    await click('e2ee-press-allow-nothing');
    await click('e2ee-start-again');
    await tick(0);
    expect(step()).toBe('start');
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
    expect(host.announced?.phase).toBe('waiting');
  });

  it('ends a failed send when the person goes back, so the next scan starts anew', async () => {
    const host = phoneHost();
    const send = host.runtime.requestAccountPairing!;
    // Like the real host: the original is retained before it is sent.
    host.runtime.requestAccountPairing = async (input) => {
      await send(input);
      throw new TypeError('Failed to fetch');
    };
    await show(host);
    await openCamera();
    await scan();
    expect(find('e2ee-scan-join-retry')).not.toBeNull();
    expect(host.cancelled).toEqual([]);
    await back();
    expect(host.cancelled).toEqual([{ expectedLookupId: pairingLookupId(CODE) }]);
    await openCamera();
    expect(step()).toBe('scan');
    expect(find('e2ee-scan-join-retry')).toBeNull();
  });

  it('keeps its announcement until a request arrived, however late the retry', async () => {
    const host = phoneHost();
    await show(host);
    const send = host.runtime.requestAccountPairing!;
    let arrive = () => {};
    host.failure = new TypeError('Failed to fetch');
    await openCamera();
    await scan();
    await tick(45_000);
    expect(host.withdrawn).toEqual([]);
    host.failure = null;
    host.runtime.requestAccountPairing = async (input) => {
      await new Promise<void>((resolve) => (arrive = resolve));
      return send(input);
    };
    await click('e2ee-scan-join-retry');
    await tick(20_000);
    expect(step()).toBe('scan');
    expect(host.withdrawn).toEqual([]);
    await act(async () => arrive());
    await tick(0);
    expect(step()).toBe('allow');
    expect(host.withdrawn).toEqual(['w1']);
  });

  it.each(['goes back', 'leaves the page'])(
    'withdraws its announcement once when the person %s before the request arrived',
    async (how) => {
      const host = phoneHost();
      const giveUp = async () => {
        if (how === 'goes back') return back();
        await render(null);
        await tick(0);
        await show(host);
      };
      await show(host);
      await openCamera();
      await giveUp();
      // Nothing was sent, so the other devices may go on asking about this phone.
      expect(host.withdrawn).toEqual([]);
      host.failure = new TypeError('Failed to fetch');
      await openCamera();
      await scan();
      await giveUp();
      expect(host.withdrawn).toEqual(['w1']);
      host.failure = null;
      const send = host.runtime.requestAccountPairing!;
      let arrive = () => {};
      host.runtime.requestAccountPairing = async (input) => {
        await new Promise<void>((resolve) => (arrive = resolve));
        return send(input);
      };
      await openCamera();
      await scan();
      await giveUp();
      expect(host.withdrawn).toHaveLength(2);
      // A late arrival is cancelled and must not withdraw what the page announced since.
      await act(async () => arrive());
      await tick(0);
      expect(host.cancelled.at(-1)).toEqual({ expectedLookupId: LOOKUP });
      expect(host.withdrawn).toHaveLength(2);
    }
  );

  it('withdraws an unanswered request on Back, and leaves an approved one alone', async () => {
    const host = phoneHost();
    let left = 0;
    await show(host, { back: () => left++ });
    await openCamera();
    await scan();
    await back();
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
    // The withdrawn code is not reported as one that failed.
    await tick();
    expect(step()).toBe('scan');
    expect(alert()).toBeUndefined();
    await scan();
    host.set({ workspaces: [row('w1', 'pending', 'approved')] });
    await tick();
    expect(step()).toBe('keys');
    await back();
    expect(left).toBe(1);
    await render(null);
    await tick(0);
    expect(host.cancelled).toHaveLength(1);
    // The keys still go to whoever comes back.
    await show(host);
    expect(step()).toBe('keys');
  });

  it('goes on with an unanswered request where the page was opened again', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    await scan();
    await render(null);
    await tick(0);
    expect(host.cancelled).toEqual([]);
    await show(host);
    await openCamera();
    expect(step()).toBe('allow');
    expect(host.submitted).toHaveLength(1);
  });

  it('asks a browser whose it is before it requests anything or starts the camera', async () => {
    const host = phoneHost();
    Object.assign(host.runtime, { openBrowserRecovery: async () => true });
    await show(host);
    expect(step()).toBe('consent');
    expect(find('e2ee-scan-join')).toBeNull();
    expect(host.started).toBe(0);
    await click('e2ee-browser-consent-confirm');
    await tick(0);
    expect(host.started).toBe(1);
    expect(find('e2ee-opens-in-browser')).toBeNull();
    await openCamera();
    expect(qr.scan).not.toBeNull();
  });

  it('announces itself again only once the old announcement is withdrawn', async () => {
    const host = phoneHost();
    await show(host);
    await openCamera();
    const withdraw = host.runtime.cancelAutomaticPairing!;
    let withdrawn = () => {};
    host.runtime.cancelAutomaticPairing = async (id) => {
      await new Promise<void>((resolve) => (withdrawn = resolve));
      return withdraw(id);
    };
    await scan();
    await back();
    await back();
    expect(step()).toBe('start');
    await tick();
    expect(host.started).toBe(1);
    await act(async () => withdrawn());
    await tick();
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
    expect(host.started).toBe(2);
  });
});

describe("a device in use: a phone's own request arrives first", () => {
  const inboxHost = (deviceName: string) => {
    const host = Object.assign(approverHost(), {
      rows: [
        {
          id: 'announced',
          workspaceId: 'w1',
          workspaceName: 'Alpha',
          deviceName,
          expiresAt: NOW + 600_000,
          phase: 'waiting',
        },
      ] as E2eeAutomaticPairingReview[],
      refused: [] as string[],
    });
    host.request = null;
    Object.assign(host.runtime, {
      pendingAutomaticPairing: async () => host.rows,
      declineAutomaticPairing: async (id: string) => {
        host.refused.push(id);
      },
    });
    return host;
  };
  const show = async (host: ReturnType<typeof inboxHost>, handheld = false) => {
    await render(device(host.runtime, handheld));
    await tick(0);
  };
  const oneWorkspace = { ...preview, workspaces: [preview.workspaces[0]!] };

  it('shows the code to scan, survives the withdrawn request, and signs only after Allow', async () => {
    const host = inboxHost('Lody iOS');
    await show(host);
    expect(phase()).toBe('showing');
    expect(find('e2ee-approval-code')).toBeNull();
    host.rows = [];
    await tick();
    expect(phase()).toBe('showing');
    host.request = preview;
    await tick();
    expect(phase()).toBe('confirm');
    expect(host.approved).toEqual([]);
    await click('e2ee-add-phone-allow');
    expect(host.approved).toEqual([['w1', 'w2']]);
  });

  it.each([
    'Lody iOS',
    'Lody Android',
    'Lody mobile web',
    'iPhone 16 Pro · iOS 26.1',
    'Pixel 9 · Android 16',
    'Safari · iPadOS',
  ])('recognises %s as a device that scans', async (name) => {
    await show(inboxHost(`${name}‮`));
    expect(phase()).toBe('showing');
  });

  it('can switch directly from showing another phone a QR code to pasting from this phone', async () => {
    const host = inboxHost('Lody iOS');
    await show(host, true);
    await click('e2ee-approval-show-code');
    await tick(0);
    expect(phase()).toBe('showing');
    expect(find('e2ee-add-phone-qr')).not.toBeNull();
    await click('e2ee-paste-from-app');
    expect(find('e2ee-add-phone-qr')).toBeNull();
    expect(find('e2ee-approval-code')).not.toBeNull();
    expect(host.approved).toEqual([]);
  });

  it('takes a late request while the phone is still announced, in one window', async () => {
    const host = inboxHost('Lody iOS');
    await show(host);
    await tick(90_000);
    host.request = oneWorkspace;
    await tick();
    expect(phase()).toBe('confirm');
    // One phone waits, not its announcement and its request.
    expect(find('waiting')!.textContent).toBe('0');
    await click('e2ee-add-phone-allow');
    expect(phase()).toBeUndefined();
    // The withdrawal may reach this device later, or never.
    await tick(30_000);
    expect(pairingWindow()).toBeNull();
    expect(host.approved).toHaveLength(1);
    // It may also be another phone's, so it waits on Home and gets a code of its own.
    expect(find('waiting')!.textContent).toBe('1');
    host.request = null;
    await click('e2ee-device-request-review');
    await tick(0);
    expect(phase()).toBe('showing');
  });

  /** Its codes, one after the other. Whoever asks did so under the first one. */
  const showsCodes = (host: ReturnType<typeof inboxHost>) => {
    const codes = [CODE, OLD_CODE];
    host.runtime.accountPairingCode = async () => ({
      pairingString: codes.shift()!,
      expiresAt: Date.now() + 600_000,
    });
    host.runtime.inspectAccountPairing = async (code) => (code === CODE ? host.request : null);
  };

  it('never asks about one phone in the window of another', async () => {
    const host = inboxHost('Lody iOS');
    const [first] = host.rows;
    showsCodes(host);
    await show(host);
    host.rows = [];
    host.request = oneWorkspace;
    await tick();
    expect(phase()).toBe('confirm');
    await close();
    // Its question waits on Home, and so does the phone that announces itself now.
    host.rows = [{ ...first!, id: 'second' }];
    await tick(30_000);
    expect(pairingWindow()).toBeNull();
    expect(find('waiting')!.textContent).toBe('2');
    await click('add-phone');
    expect(find('e2ee-add-phone-device')!.textContent).toContain('Synthetic phone');
    await close();
    // The second phone gets a code of its own, and the first one is told that it is not let in.
    await click('devices');
    const cards = document.querySelectorAll<HTMLElement>(
      '[data-testid="e2ee-device-request-review"]'
    );
    await act(async () => cards[cards.length - 1]!.click());
    await tick(30_000);
    expect(phase()).toBe('showing');
    expect(qr.payload).toBe(payload(OLD_CODE));
    expect(host.declined).toEqual(['request-1']);
    expect(host.approved).toEqual([]);
  });

  it.each([
    [
      'says that the first phone got in',
      'e2ee.letIn.done {"name":"First phone","workspaces":"Alpha"}',
    ],
    ['says that the first phone did not get in', 'e2ee.letIn.unfinished {"name":"First phone"}'],
    ['says nothing under another account', null],
  ])('%s once the window moved on to the next phone', async (how, notice) => {
    const host = inboxHost('Lody iOS');
    const [first] = host.rows;
    showsCodes(host);
    let answer!: ReturnType<typeof Promise.withResolvers<E2eeAccountPairingApproval>>;
    host.runtime.approveAccountPairing = () =>
      (answer = Promise.withResolvers<E2eeAccountPairingApproval>()).promise;
    await show(host);
    host.rows = [];
    host.request = { ...oneWorkspace, deviceName: 'First phone' };
    await tick();
    await click('e2ee-add-phone-allow');
    await close();
    host.rows = [{ ...first!, id: 'second' }];
    await tick();
    await click('devices');
    await tick(0);
    expect(phase()).toBe('showing');
    if (!notice) await render(device(inboxHost('Lody iOS').runtime));
    await act(async () =>
      how === 'says that the first phone did not get in'
        ? answer.reject(new TypeError('Failed to fetch'))
        : answer.resolve({ workspaces: [{ workspaceId: 'w1', outcome: 'admitted' }] })
    );
    // The window stays with the second phone, and nothing offers a way back to the first.
    if (notice) {
      expect(phase()).toBe('showing');
      expect(qr.payload).toBe(payload(OLD_CODE));
      expect(body()).toContain(notice);
      expect(body()).not.toContain('e2ee.joinRequest.review');
    } else expect(body()).not.toContain('First phone');
    await act(async () => toastManager.close());
  });

  it('goes on with the next phone by itself once the first one is in', async () => {
    const host = inboxHost('Lody iOS');
    const [first] = host.rows;
    host.rows = [];
    showsCodes(host);
    await show(host);
    await click('add-phone');
    await click('e2ee-add-phone-has-lody');
    host.request = oneWorkspace;
    await tick();
    host.rows = [{ ...first!, id: 'second' }];
    await tick();
    expect(phase()).toBe('confirm');
    await click('e2ee-add-phone-allow');
    expect(pairingWindow()).toBeNull();
    await tick();
    expect(phase()).toBe('showing');
    expect(qr.payload).toBe(payload(OLD_CODE));
  });

  it.each(['Lody iOS', 'Studio'])(
    'leaves a closed question closed while %s keeps asking, and asks again once it comes back',
    async (name) => {
      const host = inboxHost(name);
      const [first] = host.rows;
      await show(host);
      await close();
      // Its page makes a new announcement before the last one runs out.
      for (const [id, replaces] of [
        ['second', 'announced'],
        ['third', 'second'],
      ] as const) {
        host.rows = [{ ...first!, id, replaces }];
        await tick();
        await tick();
        expect(pairingWindow()).toBeNull();
        expect(find('waiting')!.textContent).toBe('1');
      }
      host.rows = [{ ...first!, id: 'later' }];
      await tick();
      expect(pairingWindow()).not.toBeNull();
    }
  );

  const pass = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 1000) await tick(1000);
  };

  it('closes within seconds once the phone is in elsewhere, but not while reads fail', async () => {
    const host = inboxHost('Lody mobile web');
    // Hints space out the reads, and nothing sends one for a request that never comes.
    Object.assign(host.runtime, {
      accountPairingCode: async () => ({
        pairingString: CODE,
        expiresAt: Date.now() + 600_000,
        lookupId: LOOKUP,
      }),
      subscribeAccountPairingApproval: () => () => {},
    });
    await show(host);
    await pass(60_000);
    expect(phase()).toBe('showing');
    host.failure = new TypeError('Failed to fetch');
    host.rows = [];
    await pass(30_000);
    expect(phase()).toBe('showing');
    host.failure = null;
    await pass(3000);
    expect(phase()).toBeUndefined();
    host.rows = [{ ...inboxHost('Lody mobile web').rows[0]!, id: 'another' }];
    await pass(6000);
    expect(phase()).toBe('showing');
    host.rows = [];
    await pass(8000);
    expect(phase()).toBeUndefined();
  });

  it('keeps the code of a phone that only renews its announcement', async () => {
    const host = inboxHost('Lody mobile web');
    const [first] = host.rows;
    showsCodes(host);
    await show(host);
    expect(qr.payload).toBe(PAYLOAD);
    expect(find('e2ee-add-phone-code')).toBeNull();
    await click('e2ee-add-phone-switch-code');
    expect(find('e2ee-add-phone-qr')).toBeNull();
    expect(pairingLookupId(find('e2ee-add-phone-code')!.textContent!)).toBe(LOOKUP);
    host.rows = [];
    await pass(4000);
    host.rows = [{ ...first!, id: 'second', replaces: 'announced' }];
    await pass(30_000);
    expect(phase()).toBe('showing');
    expect(pairingLookupId(find('e2ee-add-phone-code')!.textContent!)).toBe(LOOKUP);
    await click('e2ee-add-phone-switch-code');
    expect(find('e2ee-add-phone-qr')).not.toBeNull();
    expect(qr.payload).toBe(PAYLOAD);
  });

  it('never closes on a read that began before the phone sent its request', async () => {
    const host = inboxHost('Lody mobile web');
    await show(host);
    const inspect = host.runtime.inspectAccountPairing!;
    let answer = () => {};
    host.runtime.inspectAccountPairing = () =>
      new Promise((resolve) => (answer = () => resolve(null)));
    await tick();
    // It scanned the code, and withdraws its announcement now that the request arrived.
    host.runtime.inspectAccountPairing = inspect;
    host.request = preview;
    host.rows = [];
    await pass(10_000);
    await act(async () => answer());
    await pass(3000);
    expect(phase()).toBe('confirm');
    await pass(60_000);
    expect(phase()).toBe('confirm');
    expect(host.declined).toEqual([]);
  });

  it('keeps typing the phone’s code and refusing it one click away', async () => {
    const host = inboxHost('Lody Android');
    await show(host);
    await click('e2ee-approval-type-code');
    expect(phase()).toBeUndefined();
    expect(find('e2ee-approval-code')).not.toBeNull();
    await click('e2ee-approval-show-code');
    await tick(0);
    expect(phase()).toBe('showing');
    await click('e2ee-approval-not-mine');
    expect(host.refused).toEqual(['announced']);
    expect(phase()).toBeUndefined();
    expect(body()).toContain('e2ee.letIn.refused.title');
    // Refused, it neither waits on Home nor asks again.
    host.rows = [...host.rows];
    await tick();
    expect(find('waiting')!.textContent).toBe('0');
    await click('e2ee-let-in-close');
    await tick(30_000);
    expect(pairingWindow()).toBeNull();
  });

  it('lets the browser choose the app on this phone and keeps that choice after a refusal', async () => {
    const host = inboxHost('Lody iOS');
    await show(host, true);
    expect(body()).toContain('Lody iOS');
    expect(find('e2ee-add-phone-qr')).toBeNull();
    expect(find('e2ee-approval-show-code')).not.toBeNull();
    await click('e2ee-paste-from-app');
    expect(find('e2ee-approval-code')).not.toBeNull();
    await click('e2ee-approval-not-mine');
    expect(host.refused).toEqual(['announced']);
    host.rows = [];
    await tick();
    await click('e2ee-let-in-again');
    expect(find('e2ee-move-to-app-get')).toBeNull();
    expect(find('e2ee-approval-scan-start')).toBeNull();
    host.request = oneWorkspace;
    await typeInto(find('e2ee-approval-code') as HTMLInputElement, OLD_CODE);
    expect(host.approved).toEqual([]);
    await click('e2ee-approval-authorize');
    expect(host.approved).toEqual([['w1']]);
    expect(find('e2ee-move-to-app-open')).not.toBeNull();
  });

  it('goes on from getting Lody to the code once the phone is signed in', async () => {
    const host = inboxHost('Lody iOS');
    const rows = host.rows;
    host.rows = [];
    await show(host);
    await click('add-phone');
    expect(find('e2ee-add-phone-has-lody')).not.toBeNull();
    host.rows = rows;
    await tick();
    expect(phase()).toBe('showing');
    expect(find('e2ee-add-phone-has-lody')).toBeNull();
  });

  it('asks a computer for its code', async () => {
    await show(inboxHost('Studio'));
    expect(phase()).toBeUndefined();
    expect(find('e2ee-approval-code')).not.toBeNull();
  });
});

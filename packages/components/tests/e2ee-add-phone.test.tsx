// @vitest-environment jsdom
import { createStore, Provider } from 'jotai';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E2eeAccountPairingRequestState, E2eeWorkspaceRuntime } from '@lody/platform';
import { e2eeRecoveryVaultEnabledAtom } from '../src/atoms/settings';
import { formatE2eeApprovalTime } from '../src/components/e2ee/e2ee-device-note';
import { E2eeAddPhoneNotice } from '../src/components/e2ee-add-phone-notice';
import { E2eeRecoveryNotice } from '../src/components/e2ee-recovery-notice';
import {
  E2eeRecoveryHostContext,
  type RecoveryPlan,
  type RecoveryPort,
} from '../src/components/settings/e2ee/recovery-port';
import { E2eeAddPhoneDialog } from '../src/components/pages/e2ee-add-phone';
import {
  E2eeAutomaticPairingInbox,
  E2eeAutomaticPairingPage,
} from '../src/components/pages/e2ee-automatic-pairing';
import { pairingLookupId } from '../src/components/pages/e2ee-account-pairing';
import { E2eeScanToJoinDialog } from '../src/components/pages/e2ee-scan-to-join';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { offerAddPhonePrompt } from '../src/lib/e2ee-add-phone-prompt';
import {
  installWorkspaceTelemetryScope,
  postHogPrivacy,
  setTelemetryRouteTarget,
} from '../src/lib/posthog-privacy';
import { approverHost, CODE, NOW, preview, TYPO } from './e2ee-account-pairing-test-helpers';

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
vi.mock('../src/components/pages/e2ee-ledger-verification', () => ({
  LedgerQrCode: (props: { payload: string }) => {
    qr.payload = props.payload;
    return <i data-testid="qr" />;
  },
  useQrCamera: (active: boolean, onCode: (text: string) => void) => {
    qr.scan = active ? onCode : null;
    return { video: { current: null }, state: active ? 'scanning' : 'idle' };
  },
}));

const PAYLOAD = `lody://pair/${CODE.replace(/-/g, '')}`;
const LOOKUP = 'a1'.repeat(16);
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

describe('computer: add a phone', () => {
  const phase = () => find('e2ee-add-phone-dialog')?.dataset.phase;
  const show = async (host: ReturnType<typeof approverHost>, open = true, onAdded?: () => void) =>
    render(
      <E2eeAddPhoneDialog
        open={open}
        onOpenChange={() => {}}
        runtime={host.runtime}
        onAdded={onAdded}
      />
    );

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
    expect(find('e2ee-add-phone-device')!.textContent).toBe('Synthetic phone');
    expect(find('qr')).toBeNull();
    await tick(60_000);
    expect(host.approved).toEqual([]);
    const beta = document.querySelector<HTMLElement>('[data-workspace-id="w2"]')!;
    expect(beta.getAttribute('aria-checked')).toBe('true');
    await act(async () => beta.click());
    await click('e2ee-add-phone-allow');
    expect(host.approved).toEqual([['w1']]);
    expect(phase()).toBe('done');
    expect(document.body.textContent).toContain('e2ee.addPhone.done.title');
    await show(host, false);
    await tick();
    expect(host.declined).toEqual([]);
  });

  it('shows what the phone says it is and when it asked, and notes exactly that on Allow', async () => {
    const host = approverHost();
    const [alpha, beta] = preview.workspaces;
    host.request = {
      ...preview,
      deviceName: 'iPhone 16 Pro\u202e · iOS 26.1\n',
      workspaces: [
        { ...alpha!, deviceId: 'a1'.repeat(32) },
        { ...beta!, deviceId: 'b2'.repeat(32), admitted: true },
      ],
    };
    await show(host);
    await tick();
    expect(find('e2ee-add-phone-device')!.textContent).toBe('iPhone 16 Pro · iOS 26.1');
    expect(document.body.textContent).toContain('e2ee.addPhone.confirm.device');
    expect(find('e2ee-add-phone-requested')!.textContent).toContain(
      formatE2eeApprovalTime(NOW, undefined)
    );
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
    await tick(60_000);
    outcome = 'awaiting-delivery';
    const second = Date.now();
    await click('e2ee-add-phone-retry');
    expect(times()).toEqual([first, second]);
    await tick(60_000);
    await click('e2ee-add-phone-retry');
    expect(times()).toEqual([first, second]);
  });

  it('refuses the phone on request and signs nothing', async () => {
    const host = approverHost();
    await show(host);
    await tick();
    await click('e2ee-add-phone-refuse');
    expect(phase()).toBe('declined');
    expect(host.declined).toEqual(['request-1']);
    expect(host.approved).toEqual([]);
  });

  it('closing cancels the offer: a phone that answered it is refused, also unseen', async () => {
    const host = approverHost();
    await show(host);
    expect(phase()).toBe('showing');
    await show(host, false);
    await tick();
    expect(host.declined).toEqual(['request-1']);
    const inspected = host.inspected.length;
    await tick(30_000);
    expect(host.inspected).toHaveLength(inspected);
    expect(host.approved).toEqual([]);
  });

  it('an account change ends the offer: the old code is refused and cannot be allowed', async () => {
    const before = approverHost();
    await show(before);
    await tick();
    expect(phase()).toBe('confirm');
    const after = approverHost();
    after.request = null;
    await show(after);
    await tick(0);
    expect(before.declined).toEqual(['request-1']);
    expect(phase()).toBe('showing');
    expect(find('e2ee-add-phone-allow')).toBeNull();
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

  it('shows the same code as text, and a new one as a QR code again', async () => {
    const host = approverHost();
    host.request = null;
    let codes = 0;
    host.runtime.accountPairingCode = async () => {
      codes += 1;
      return { pairingString: CODE, expiresAt: Date.now() + 600_000 };
    };
    await show(host);
    await click('e2ee-add-phone-switch-code');
    expect(find('e2ee-add-phone-code')!.textContent).toBe(CODE);
    expect(find('qr')).toBeNull();
    await click('e2ee-add-phone-switch-code');
    expect(find('qr')).not.toBeNull();
    expect(codes).toBe(1);
    await click('e2ee-add-phone-switch-code');
    await show(host, false);
    await show(host);
    expect(codes).toBe(2);
    expect(find('e2ee-add-phone-code')).toBeNull();
    expect(find('qr')).not.toBeNull();
  });

  it('ends at its deadline, on reuse and on an unverifiable request, then offers a new code', async () => {
    const host = approverHost();
    host.request = null;
    host.runtime.accountPairingCode = async () => ({
      pairingString: CODE,
      expiresAt: Date.now() + 600_000,
    });
    await show(host);
    await tick(601_000);
    expect(phase()).toBe('ended');
    expect(find('qr')).toBeNull();
    await click('e2ee-add-phone-new-code');
    expect(phase()).toBe('showing');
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

  it('pauses telemetry and recording while the code or scanner is on screen', async () => {
    const uninstall = installWorkspaceTelemetryScope(() => 'workspace');
    setTelemetryRouteTarget('workspace', true);
    try {
      expect(postHogPrivacy.isAllowed()).toBe(true);
      await show(approverHost());
      expect(postHogPrivacy.isAllowed()).toBe(false);
      await render(null);
      expect(postHogPrivacy.isAllowed()).toBe(true);
      await render(
        <E2eeScanToJoinDialog
          open
          onOpenChange={() => {}}
          runtime={phoneHost().runtime}
          workspaceIds={[]}
        />
      );
      expect(postHogPrivacy.isAllowed()).toBe(false);
    } finally {
      setTelemetryRouteTarget(null, false);
      uninstall();
    }
  });
});

/** A phone's host: one retained request, like the portable host keeps. */
function phoneHost() {
  const host = {
    state: null as E2eeAccountPairingRequestState | null,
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
  host.runtime = {
    requestAccountPairing: async (input: unknown) => {
      host.submitted.push(input);
      if (host.failure) throw host.failure;
      host.state = {
        lookupId: LOOKUP,
        direction: 'approver-shows',
        pairingString: null,
        expiresAt: NOW + 600_000,
        status: 'waiting',
        workspaces: [
          { workspaceId: 'w1', name: 'Alpha', state: 'pending', approval: 'waiting' },
          { workspaceId: 'w2', name: 'Beta', state: 'pending', approval: 'waiting' },
        ],
      };
      return host.state;
    },
    accountPairingRequest: async () => host.state,
    cancelAccountPairing: async (input: unknown) => {
      host.cancelled.push(input);
      // The real host keeps a cancelled request and reports it as expired.
      if (host.state) host.set({ status: 'expired' });
    },
    cancelAutomaticPairing: async (id: string) => {
      host.withdrawn.push(id);
    },
    automaticPairingState: async () => null,
    startAutomaticPairing: async () => {
      host.started++;
      return {
        id: 'own',
        workspaceId: 'w1',
        workspaceName: 'Alpha',
        deviceName: 'Phone',
        pairingString: CODE,
        phase: 'waiting',
        expiresAt: NOW + 600_000,
      };
    },
  } as unknown as E2eeWorkspaceRuntime;
  return host;
}

describe('phone: scan to join', () => {
  const phase = () => find('e2ee-scan-join-dialog')?.dataset.phase;
  const body = () => document.body.textContent ?? '';
  const show = async (host: ReturnType<typeof phoneHost>, open = true) =>
    render(
      <E2eeScanToJoinDialog
        open={open}
        onOpenChange={() => {}}
        runtime={host.runtime}
        workspaceIds={['w1', 'w2']}
      />
    );
  const scan = async (value = PAYLOAD) => {
    await act(async () => qr.scan!(value));
    await tick(0);
  };

  it('submits the scanned code once, says to click Allow, and joins only once approved', async () => {
    const host = phoneHost();
    await show(host);
    await scan();
    expect(host.submitted).toEqual([{ pairingString: PAYLOAD }]);
    expect(host.withdrawn).toEqual(['w1', 'w2']);
    expect(phase()).toBe('waiting');
    expect(body()).toContain('e2ee.scanJoin.waiting.title');
    expect(qr.scan).toBeNull();
    await tick(30_000);
    expect(phase()).toBe('waiting');
    host.set({
      workspaces: [
        { workspaceId: 'w1', name: 'Alpha', state: 'pending', approval: 'approved' },
        { workspaceId: 'w2', name: 'Beta', state: 'pending', approval: 'omitted' },
      ],
    });
    await tick();
    expect(body()).toContain('e2ee.scanJoin.joining.title');
    host.set({
      workspaces: [
        { workspaceId: 'w1', name: 'Alpha', state: 'joined', approval: 'approved' },
        { workspaceId: 'w2', name: 'Beta', state: 'pending', approval: 'omitted' },
      ],
    });
    await tick();
    expect(phase()).toBe('joined');
    expect(body()).toContain('Alpha');
    expect(body()).not.toContain('Beta');
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
  });

  it.each([
    ['declined', 'e2ee.scanJoin.declined.title'],
    ['expired', 'e2ee.scanJoin.expired.title'],
    ['upgrade-required', 'e2ee.accountPair.upgrade.web'],
  ] as const)(
    'says when the request is %s and offers the right next action',
    async (status, copy) => {
      const host = phoneHost();
      await show(host);
      await scan();
      host.set({ status });
      await tick();
      expect(phase()).toBe('ended');
      expect(body()).toContain(copy);
      if (status === 'upgrade-required') {
        expect(body()).toContain('common.refresh');
        expect(find('e2ee-scan-join-again')).toBeNull();
        return;
      }
      await click('e2ee-scan-join-again');
      expect(phase()).toBe('scan');
      expect(qr.scan).not.toBeNull();
    }
  );

  it('offers cancel while scan-to-join is submitting', async () => {
    const host = phoneHost();
    host.runtime.requestAccountPairing = () => new Promise(() => {});
    await show(host);
    await scan();
    expect(phase()).toBe('submitting');
    expect(find('e2ee-scan-join-cancel')).not.toBeNull();
  });

  it('sends nothing for another QR code or a mistyped one', async () => {
    const host = phoneHost();
    await show(host);
    await scan('https://example.invalid/not-a-pairing-code');
    expect(body()).toContain('e2ee.scanJoin.unreadable');
    await click('e2ee-scan-join-again');
    await scan(`lody://pair/${TYPO.replace(/-/g, '')}`);
    expect(body()).toContain('e2ee.scanJoin.unreadable');
    expect(host.submitted).toEqual([]);
  });

  it('explains a used code for the phone, and resends the same code after an outage', async () => {
    const host = phoneHost();
    await show(host);
    host.failure = refusal('pairing-used');
    await scan();
    expect(phase()).toBe('ended');
    expect(body()).toContain('e2ee.scanJoin.expired.help');
    await click('e2ee-scan-join-again');
    host.failure = new TypeError('Failed to fetch');
    await scan();
    expect(phase()).toBe('failed');
    host.failure = null;
    await click('e2ee-scan-join-retry');
    await tick(0);
    expect(phase()).toBe('waiting');
    expect(host.submitted).toHaveLength(3);
    expect(host.submitted[2]).toEqual(host.submitted[1]);
  });

  it('closing after a failed send ends it, so reopening scans instead of waiting', async () => {
    const host = phoneHost();
    const send = host.runtime.requestAccountPairing!;
    // Like the real host: the original is retained before it is sent.
    host.runtime.requestAccountPairing = async (input) => {
      await send(input);
      throw new TypeError('Failed to fetch');
    };
    await show(host);
    await scan();
    expect(phase()).toBe('failed');
    expect(host.cancelled).toEqual([]);
    await show(host, false);
    await tick(0);
    expect(host.cancelled).toEqual([{ expectedLookupId: pairingLookupId(CODE) }]);
    await show(host);
    await tick(0);
    expect(phase()).toBe('scan');
  });

  it('keeps its announcement until a request arrived, however late the retry', async () => {
    const host = phoneHost();
    await show(host);
    const send = host.runtime.requestAccountPairing!;
    let arrive = () => {};
    host.failure = new TypeError('Failed to fetch');
    await scan();
    expect(phase()).toBe('failed');
    await tick(45_000);
    expect(host.withdrawn).toEqual([]);
    host.failure = null;
    host.runtime.requestAccountPairing = async (input) => {
      await new Promise<void>((resolve) => (arrive = resolve));
      return send(input);
    };
    await click('e2ee-scan-join-retry');
    await tick(20_000);
    expect(phase()).toBe('submitting');
    expect(host.withdrawn).toEqual([]);
    await act(async () => arrive());
    await tick(0);
    expect(phase()).toBe('waiting');
    expect(host.withdrawn).toEqual(['w1', 'w2']);
  });

  it.each(['closes', 'leaves the page'])(
    'withdraws its announcement once when the person %s before the request arrived',
    async (how) => {
      const host = phoneHost();
      const giveUp = () => (how === 'closes' ? show(host, false) : render(null));
      await show(host);
      await giveUp();
      await tick(0);
      // Nothing was sent: the phone's own code is still good.
      expect(host.withdrawn).toEqual([]);
      await show(host);
      host.failure = new TypeError('Failed to fetch');
      await scan();
      await giveUp();
      await tick(0);
      expect(host.withdrawn).toEqual(['w1', 'w2']);
      host.failure = null;
      const send = host.runtime.requestAccountPairing!;
      let arrive = () => {};
      host.runtime.requestAccountPairing = async (input) => {
        await new Promise<void>((resolve) => (arrive = resolve));
        return send(input);
      };
      await show(host);
      await scan();
      await giveUp();
      await tick(0);
      expect(host.withdrawn).toHaveLength(4);
      // A late arrival is cancelled and must not withdraw what the page announced since.
      await act(async () => arrive());
      await tick(0);
      expect(host.cancelled.at(-1)).toEqual({ expectedLookupId: LOOKUP });
      expect(host.withdrawn).toHaveLength(4);
    }
  );

  it('reopening after a cancel scans again instead of reporting the cancelled code', async () => {
    const host = phoneHost();
    await show(host);
    await scan();
    expect(phase()).toBe('waiting');
    await show(host, false);
    await tick(0);
    await show(host);
    await tick();
    expect(phase()).toBe('scan');
  });

  it('names an approved workspace that never finished instead of spinning', async () => {
    const host = phoneHost();
    await show(host);
    await scan();
    const workspaces = [
      { workspaceId: 'w1', name: 'Alpha', state: 'joined' as const, approval: 'approved' as const },
      { workspaceId: 'w2', name: 'Beta', state: 'pending' as const, approval: 'approved' as const },
    ];
    host.set({ workspaces });
    await tick();
    expect(phase()).toBe('joined');
    expect(find('e2ee-scan-join-unfinished')).toBeNull();
    host.set({ status: 'expired' });
    await tick();
    expect(body()).toContain('e2ee.scanJoin.unfinished {"name":"Beta"}');
    expect(body()).toContain('e2ee.scanJoin.unfinished.help');
    expect(document.querySelector('[data-state="pending"] svg, [role="progressbar"]')).toBeNull();
  });

  it('closing withdraws an unanswered request and keeps an approved one', async () => {
    const host = phoneHost();
    await show(host);
    await scan();
    await show(host, false);
    await tick(0);
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
    await show(host);
    await scan();
    host.set({
      workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'pending', approval: 'approved' }],
    });
    await tick();
    await show(host, false);
    await tick(0);
    expect(host.cancelled).toHaveLength(1);
    await show(host);
    await tick(0);
    expect(phase()).toBe('waiting');
    expect(body()).toContain('e2ee.scanJoin.joining.title');
  });

  it('asks a browser for consent before the camera starts', async () => {
    const host = phoneHost();
    Object.assign(host.runtime, { openBrowserRecovery: async () => true });
    await show(host);
    expect(qr.scan).toBeNull();
    await act(async () => document.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    expect(qr.scan).not.toBeNull();
  });

  it('on the waiting page replaces the own request while scanning and enters once joined', async () => {
    const host = phoneHost();
    let joined = 0;
    const page = (force: boolean) => (
      <ForceMobileLayoutProvider force={force}>
        <E2eeAutomaticPairingPage
          runtime={host.runtime}
          workspaceId="w1"
          onJoined={() => joined++}
          onBack={() => {}}
        />
      </ForceMobileLayoutProvider>
    );
    await render(page(true));
    await tick(0);
    expect(host.started).toBe(1);
    await click('e2ee-scan-join');
    await scan();
    await tick(30_000);
    expect(host.started).toBe(1);
    expect(joined).toBe(0);
    host.set({
      status: 'joined',
      workspaces: [{ workspaceId: 'w1', name: 'Alpha', state: 'joined', approval: 'approved' }],
    });
    await tick();
    expect(joined).toBe(1);
    expect(body()).toContain('e2ee.auto.syncing.title');
    await tick(30_000);
    expect(host.started).toBe(1);
    expect(joined).toBe(1);
  });

  it('on the waiting page returns to the own code after the scan is closed', async () => {
    const host = phoneHost();
    await render(
      <ForceMobileLayoutProvider force>
        <E2eeAutomaticPairingPage
          runtime={host.runtime}
          workspaceId="w1"
          onJoined={() => {}}
          onBack={() => {}}
        />
      </ForceMobileLayoutProvider>
    );
    await tick(0);
    await click('e2ee-scan-join');
    let withdrawn = () => {};
    host.runtime.cancelAutomaticPairing = () =>
      new Promise<void>((resolve) => (withdrawn = resolve));
    await scan();
    await click('e2ee-scan-join-cancel');
    await tick();
    // A new announcement never races the withdrawal of the old one.
    expect(host.started).toBe(1);
    await act(async () => withdrawn());
    await tick();
    expect(host.cancelled).toEqual([{ expectedLookupId: LOOKUP }]);
    expect(host.started).toBeGreaterThan(1);
    expect(find('e2ee-auto-pair-code')!.textContent).toBe(CODE);
  });
});

describe("computer: a phone's own request arrives first", () => {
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
      ],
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
    const Layout = handheld ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
    await render(
      <Layout force>
        <E2eeAutomaticPairingInbox runtime={host.runtime as E2eeWorkspaceRuntime}>
          <i />
        </E2eeAutomaticPairingInbox>
      </Layout>
    );
    await tick(0);
  };
  const dialog = () => find('e2ee-add-phone-dialog');

  it('shows the code to scan, survives the withdrawn request, and signs only after Allow', async () => {
    const host = inboxHost('Lody iOS');
    await show(host);
    expect(dialog()!.dataset.phase).toBe('showing');
    expect(find('e2ee-approval-code')).toBeNull();
    host.rows = [];
    await tick();
    expect(dialog()!.dataset.phase).toBe('showing');
    expect(find('e2ee-approval-type-code')).toBeNull();
    host.request = preview;
    await tick();
    expect(dialog()!.dataset.phase).toBe('confirm');
    expect(host.approved).toEqual([]);
    await click('e2ee-add-phone-allow');
    expect(host.approved).toEqual([['w1', 'w2']]);
  });

  it.each(['iPhone 16 Pro · iOS 26.1', 'Pixel 9 · Android 16', 'Safari · iPadOS'])(
    'recognises %s as a device that scans, and shows its name cleaned',
    async (name) => {
      await show(inboxHost(`${name}\u202e`));
      expect(dialog()!.dataset.phase).toBe('showing');
      expect(dialog()!.textContent).toContain(JSON.stringify({ device: name, workspace: 'Alpha' }));
    }
  );

  it('takes a late request while the phone is still announced, in one window', async () => {
    const host = inboxHost('Lody iOS');
    await show(host);
    await tick(90_000);
    host.request = preview;
    await tick();
    expect(dialog()!.dataset.phase).toBe('confirm');
    await click('e2ee-add-phone-allow');
    expect(dialog()!.dataset.phase).toBe('done');
    await click('e2ee-add-phone-finish');
    // The withdrawal may reach this computer later, or never.
    await tick(30_000);
    expect(dialog()).toBeNull();
    expect(find('e2ee-approval-code')).toBeNull();
    expect(host.approved).toHaveLength(1);
  });

  it('closes once the phone stopped asking and nothing arrived under the code', async () => {
    const host = inboxHost('Lody iOS');
    await show(host);
    await tick(60_000);
    expect(dialog()!.dataset.phase).toBe('showing');
    host.rows = [];
    await tick();
    await tick(20_000);
    expect(dialog()!.dataset.phase).toBe('showing');
    host.failure = new TypeError('Failed to fetch');
    await tick(20_000);
    expect(dialog()!.dataset.phase).toBe('showing');
    host.failure = null;
    await tick();
    await tick();
    expect(dialog()).toBeNull();
  });

  it('keeps a request that arrives late in the gap open until it is answered', async () => {
    const host = inboxHost('Lody iOS');
    await show(host);
    host.rows = [];
    await tick();
    await tick(25_000);
    host.request = preview;
    await tick();
    await tick(120_000);
    expect(dialog()!.dataset.phase).toBe('confirm');
    expect(host.declined).toEqual([]);
  });

  it('keeps typing the phone’s code and refusing it one click away', async () => {
    const host = inboxHost('Lody Android');
    await show(host);
    await click('e2ee-approval-type-code');
    expect(dialog()).toBeNull();
    expect(find('e2ee-approval-code')).not.toBeNull();
    await click('e2ee-approval-show-code');
    expect(dialog()!.dataset.phase).toBe('showing');
    await click('e2ee-approval-not-mine');
    expect(host.refused).toEqual(['announced']);
    expect(dialog()).toBeNull();
    expect(find('e2ee-approval-code')).toBeNull();
  });

  it.each([
    ['another computer asks', 'Studio', false],
    ['this device is a phone itself', 'Lody iOS', true],
  ])('asks for the typed code first when %s', async (_, name, handheld) => {
    await show(inboxHost(name), handheld);
    expect(dialog()).toBeNull();
    expect(find('e2ee-approval-code')).not.toBeNull();
  });
});

describe('prompt inside the workspace', () => {
  const notice = (host: ReturnType<typeof approverHost>, key: number) => (
    <ForceDesktopLayoutProvider>
      <E2eeAddPhoneNotice key={key} workspaceId="w1" accountId="a1" runtime={host.runtime} />
    </ForceDesktopLayoutProvider>
  );
  it('appears only after a creation or first join, opens the dialog, and stays dismissed', async () => {
    const host = approverHost();
    await render(notice(host, 0));
    expect(find('e2ee-add-phone-notice')).toBeNull();
    offerAddPhonePrompt(localStorage, 'a1', 'w1');
    await render(notice(host, 1));
    await click('e2ee-add-phone-notice-open');
    expect(find('e2ee-add-phone-dialog')).not.toBeNull();
    await click('e2ee-add-phone-notice-dismiss');
    expect(find('e2ee-add-phone-notice')).toBeNull();
    offerAddPhonePrompt(localStorage, 'a1', 'w1');
    await render(notice(host, 2));
    expect(find('e2ee-add-phone-notice')).toBeNull();
  });
  it('stays away on a phone and on a computer that cannot approve', async () => {
    const host = approverHost();
    offerAddPhonePrompt(localStorage, 'a1', 'w1');
    await render(
      <ForceMobileLayoutProvider force>
        <E2eeAddPhoneNotice workspaceId="w1" accountId="a1" runtime={host.runtime} />
      </ForceMobileLayoutProvider>
    );
    expect(find('e2ee-add-phone-notice')).toBeNull();
    const { approveAccountPairing: _, ...readOnly } = host.runtime;
    await render(
      <ForceDesktopLayoutProvider>
        <E2eeAddPhoneNotice workspaceId="w1" accountId="a1" runtime={readOnly} />
      </ForceDesktopLayoutProvider>
    );
    expect(find('e2ee-add-phone-notice')).toBeNull();
  });
  it.each([
    ['no backup exists', 'missing'],
    ['the backup does not cover the workspace', 'uncovered'],
    ['the workspace was opened with the backup', 'restored'],
    ['the backup cannot be read', 'unreadable'],
  ])('never shows beside the recovery reminder when %s', async (_, outcome) => {
    const host = approverHost();
    const plan = Promise.withResolvers<RecoveryPlan>();
    const port = { plan: () => plan.promise } as unknown as RecoveryPort;
    const store = createStore();
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    offerAddPhonePrompt(localStorage, 'a1', 'w1');
    await render(
      <Provider store={store}>
        <E2eeRecoveryHostContext.Provider value={{ port }}>
          <E2eeRecoveryNotice workspaceId="w1" accountId="a1" onSetup={() => {}}>
            {notice(host, 0)}
          </E2eeRecoveryNotice>
        </E2eeRecoveryHostContext.Provider>
      </Provider>
    );
    const prompts = () =>
      ['e2ee-chat-recovery-notice', 'e2ee-add-phone-notice'].filter((id) => find(id));
    expect(prompts()).toEqual([]);
    await act(async () => {
      if (outcome === 'unreadable') plan.reject(new Error('offline'));
      else if (outcome === 'missing')
        plan.resolve({ hasVault: false, covered: [], methods: [] } as unknown as RecoveryPlan);
      else
        plan.resolve({
          hasVault: true,
          replacing: false,
          covered: [
            {
              id: 'w1',
              name: 'Design',
              status: { kind: 'notSet', ...(outcome === 'restored' ? { restored: true } : {}) },
            },
          ],
          uncovered: [],
        });
    });
    if (outcome === 'missing' || outcome === 'uncovered') {
      expect(prompts()).toEqual(['e2ee-chat-recovery-notice']);
      await click('e2ee-chat-recovery-dismiss');
    }
    expect(prompts()).toEqual(['e2ee-add-phone-notice']);
  });
  it('is finished once a phone was added', async () => {
    const host = approverHost();
    offerAddPhonePrompt(localStorage, 'a1', 'w1');
    await render(notice(host, 0));
    await click('e2ee-add-phone-notice-open');
    await tick();
    await click('e2ee-add-phone-allow');
    expect(find('e2ee-add-phone-dialog')!.dataset.phase).toBe('done');
    await render(notice(host, 1));
    expect(find('e2ee-add-phone-notice')).toBeNull();
  });

  it('escapes an unanswered creating spinner in add-phone with cancel or timeout', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
    });
    vi.setSystemTime(NOW);
    const host = approverHost();
    host.runtime.accountPairingCode = () => new Promise(() => {});
    await render(<E2eeAddPhoneDialog open onOpenChange={() => {}} runtime={host.runtime} />);
    expect(find('e2ee-add-phone-dialog')!.dataset.phase).toBe('creating');
    expect(find('e2ee-add-phone-cancel')).not.toBeNull();
    await tick(15_000);
    expect(find('e2ee-add-phone-dialog')!.dataset.phase).toBe('ended');
    expect(find('e2ee-add-phone-new-code')).not.toBeNull();
  });
});

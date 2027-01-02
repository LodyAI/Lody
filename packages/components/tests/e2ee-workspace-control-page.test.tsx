import { ConvexError } from 'convex/values';
import { toastManager } from '../src/lib/toast';
import { WorkspaceOwnershipTransfer } from '../src/components/settings/workspace-ownership-transfer';
import en from '../../../locales/en.json';
import zhCN from '../../../locales/zh_CN.json';
// @vitest-environment jsdom
import { ClientCustodyError } from '@lody/e2ee-core/services';
import { classifyE2eeControlFailure } from '../src/lib/e2ee-control-failure';
import { E2eeMemberActions } from '../src/components/pages/e2ee-member-actions';
import { E2eeLostAccess } from '../src/components/pages/e2ee-lost-access';
import { E2eeIdentityRecovery } from '../src/components/pages/e2ee-identity-recovery';
import { E2eeLostAllRecovery } from '../src/components/pages/e2ee-lost-all-recovery';
import { E2eeLedgerAudit } from '../src/components/pages/e2ee-ledger-audit';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import { useState, type ComponentProps } from 'react';
import { Result } from 'effect';
import { Bytes } from '@lody/e2ee-core/protocol';
import { testDevice } from '../../e2ee-core/test/ledger-devices';
import {
  appendUnsupportedRecord,
  appendVectorRecord,
  ledgerVector,
  vectorSigner,
} from './e2ee-ledger-vector';
import { E2eeWorkspaceControlPage } from '../src/components/pages/e2ee-workspace-control-page';
import { E2eeWorkspaceCreationOption } from '../src/components/pages/e2ee-workspace-creation-option';
import { setXWingHpkeWasmEnabled } from '@lody/e2ee-core/internal';
import {
  appendLedgerHistory,
  bytesToHex,
  type VerifiedLedgerHistory,
} from '../src/lib/e2ee-ledger-history';
import { ledgerOverview } from '../src/lib/e2ee-ledger-overview';
import { ledgerVerificationCode } from '../src/lib/e2ee-ledger-verification';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n({ keyLabels: true, exposeValues: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
});

function render(overrides: Partial<ComponentProps<typeof E2eeWorkspaceControlPage>>) {
  const props: ComponentProps<typeof E2eeWorkspaceControlPage> = {
    workspaceId: 'workspace-1',
    history: null,
    loading: false,
    failure: null,
    diagnostics: () => '{"kind":"lody-e2ee-workspace-diagnostics"}',
    onRepairLocal: vi.fn(),
    onResetProgress: vi.fn(),
    onLoadMore: vi.fn(),
    onRefresh: vi.fn(),
    onBack: vi.fn(),
    ...overrides,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(withTestI18n(<E2eeWorkspaceControlPage {...props} />, testI18n)));
  return props;
}

const button = (label: string) =>
  [...container!.querySelectorAll('button')].find((item) => item.textContent === label);

const memberRows = () => [...container!.querySelectorAll('[data-testid="e2ee-member"]')];

describe('encrypted workspace control page recovery', () => {
  it('guides an unapproved portable device without offering destructive identity recovery', () => {
    render({ failure: { kind: 'approval-required', code: 'approval-required' } });
    expect(container!.textContent).toContain('e2ee.pair.desktopApprovalRequired');
    expect(container!.textContent).toContain('e2ee.pair.help');
    expect(button('e2ee.control.repairLocal')).toBeUndefined();
    expect(button('e2ee.control.resetProgress')).toBeUndefined();
  });
  it.each(['locked', 'indeterminate', 'unavailable'] as const)(
    'shows explicit %s custody guidance without destructive recovery',
    (reason) => {
      const props = render({
        failure: classifyE2eeControlFailure(new ClientCustodyError({ reason })),
      });
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
        `e2ee.custody.${reason}.title`
      );
      expect(container!.textContent).toContain(`e2ee.custody.${reason}.help`);
      expect(container!.textContent).not.toContain('e2ee.control.status.unreachable');
      expect(button('e2ee.control.repairLocal')).toBeUndefined();
      expect(button('e2ee.control.resetProgress')).toBeUndefined();
      expect(props.onRepairLocal).not.toHaveBeenCalled();
      expect(props.onResetProgress).not.toHaveBeenCalled();
    }
  );

  it('requires a second confirmation before resetting observed history progress', () => {
    const props = render({ failure: { kind: 'progress-conflict', code: 'rolled-back' } });
    expect(container!.textContent).toContain('e2ee.control.failure.progressConflict');
    act(() => button('e2ee.control.resetProgress')!.click());
    expect(props.onResetProgress).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('e2ee.control.resetProgressWarning');
    act(() => button('e2ee.control.resetProgressConfirm')!.click());
    expect(props.onResetProgress).toHaveBeenCalledTimes(1);
  });

  it('offers no local reset for an identity conflict and repair only for unreadable caches', () => {
    render({ failure: { kind: 'identity-conflict', code: 'pin-mismatch' } });
    expect(button('e2ee.control.resetProgress')).toBeUndefined();
    expect(button('e2ee.control.repairLocal')).toBeUndefined();
    expect(button('e2ee.control.copyDiagnostics')).toBeDefined();
    act(() => root?.unmount());
    const props = render({
      failure: { kind: 'local-corrupt', code: 'Invalid workspace mode proof' },
    });
    act(() => button('e2ee.control.repairLocal')!.click());
    expect(props.onRepairLocal).toHaveBeenCalledTimes(1);
  });

  it('gives each failure one next step that does something, with diagnostics secondary', () => {
    const opened: string[] = [];
    render({
      presentation: 'members',
      failure: { kind: 'local-identity', code: 'missing' },
      openSection: (tab) => () => opened.push(tab),
    });
    expect(container!.textContent).toContain('e2ee.failure.identity.title');
    act(() => button('e2ee.failure.action.devices')!.click());
    act(() => button('e2ee.failure.action.recovery')!.click());
    expect(opened).toEqual(['devices', 'recovery']);
    act(() => root?.unmount());
    // Nothing leads there: the action is not offered.
    render({ failure: { kind: 'local-identity', code: 'missing' } });
    expect(button('e2ee.failure.action.devices')).toBeUndefined();
    act(() => root?.unmount());

    // An update is offered only where the host can check for one.
    render({ failure: { kind: 'upgrade', code: 'capability' } });
    expect(button('e2ee.failure.action.update')).toBeUndefined();
    expect(button('e2ee.control.copyDiagnostics')).toBeDefined();
    act(() => root?.unmount());
    const onCheckForUpdates = vi.fn();
    render({ failure: { kind: 'upgrade', code: 'capability' }, onCheckForUpdates });
    act(() => button('e2ee.failure.action.update')!.click());
    expect(onCheckForUpdates).toHaveBeenCalledTimes(1);
    act(() => root?.unmount());

    const props = render({
      failure: classifyE2eeControlFailure(new ClientCustodyError({ reason: 'locked' })),
    });
    act(() => button('e2ee.failure.action.refresh')!.click());
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
  });

  it('shows the diagnostics report when the clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error('denied')) },
    });
    render({ failure: { kind: 'server', code: 'bad-signature' } });
    const code = container!.querySelector('details code');
    expect(code?.textContent).toBe('bad-signature');
    expect(code?.closest('details')?.open).toBe(false);
    const paragraphs = container!.querySelectorAll('[data-failure-kind="server"] p');
    expect(
      [...paragraphs].find(
        (p) => !p.closest('details') && p.textContent === 'e2ee.control.failure.server'
      )
    ).toBeDefined();
    await act(async () => {
      button('e2ee.control.copyDiagnostics')!.click();
      await Promise.resolve();
    });
    const report = container!.querySelector('pre')?.closest('details');
    expect(report?.open).toBe(true);
    expect(container!.textContent).toContain('lody-e2ee-workspace-diagnostics');
  });
});

describe('encrypted workspace control page reading', () => {
  // Independent synthetic ledger v2 vector signed by fixed test keys, extended with
  // genuine records its owner device signs: the removal of the Guest, and a declaration
  // of a capability this client does not implement.
  const vector = ledgerVector;
  const page = (records: readonly { hex: string; hash: string }[]) => ({
    workspaceId: 'w',
    genesisHash: vector.anchor,
    checkpoint: { headHash: records.at(-1)!.hash, length: records.length },
    startIndex: 0,
    nextCursor: null,
    recordsHex: records.map((record) => record.hex),
  });
  const expected = (localPin: string | null) => ({
    workspaceId: 'w',
    genesisHash: vector.anchor,
    localPin,
  });
  let removed: { hex: string; hash: string }[];
  let full: VerifiedLedgerHistory;
  beforeAll(async () => {
    const owner = await vectorSigner('owner');
    removed = [
      ...vector.records,
      await appendVectorRecord(vector.records, owner, {
        _tag: 'RemoveMember',
        membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(0xb3))),
      }),
    ];
    full = appendLedgerHistory(
      null,
      page([...vector.records, await appendUnsupportedRecord(vector.records, owner, [9, [3]])]),
      expected(vector.anchor)
    );
  });
  const history = (localPin: string | null) =>
    appendLedgerHistory(null, page(vector.records.slice(0, 11)), expected(localPin));

  it('names the genesis member after this account only when this device holds the pin', () => {
    const you = { name: 'Alex Chen' };
    const profiles = new Map([['a2'.repeat(32), { name: 'Jordan Lee' }]]);
    render({ history: history(vector.anchor), you, presentation: 'members' });
    let text = container!.textContent!;
    expect(text).toContain('Alex Chen');
    expect(text).toContain('e2ee.control.you');
    act(() => root?.unmount());
    render({ history: history(vector.anchor), you, presentation: 'encryption' });
    expect(container!.textContent).toContain('"actor":"Alex Chen"');
    act(() => root?.unmount());
    render({ history: history(null), you, memberProfiles: profiles, presentation: 'members' });
    text = container!.textContent!;
    expect(text).not.toContain('Alex Chen');
    expect(text).toContain('Jordan Lee');
  });

  it('maps profiles through verified crypto users without changing roles, members or verification', () => {
    const verified = history(vector.anchor);
    const before = ledgerVerificationCode(verified).stateDigest;
    const forged = { name: 'Display owner', role: 'guest', signingPublicKey: 'forged' };
    const profiles = new Map([
      ['a2'.repeat(32), forged],
      ['ff'.repeat(32), { name: 'Not a ledger member' }],
    ]);
    render({
      history: verified,
      memberProfiles: profiles,
      you: { name: 'Wrong creator' },
      presentation: 'members',
    });
    const members = memberRows();
    expect(members).toHaveLength(3);
    expect(members.some((row) => row.textContent!.includes('Display owner'))).toBe(true);
    expect(members[0]!.textContent).toContain('e2ee.values.owner');
    expect(container!.textContent).not.toContain('Not a ledger member');
    expect(container!.textContent).not.toContain('Wrong creator');
    act(() => root?.unmount());
    render({ history: verified, memberProfiles: profiles, presentation: 'encryption' });
    expect(container!.querySelector('[aria-label="e2ee.verify.codeLabel"]')!.textContent).toBe(
      before
    );
    expect(ledgerVerificationCode(verified).stateDigest).toBe(before);
  });

  it('lets two people compare by eye when scanning is not possible, with only equal or different', async () => {
    render({ history: history(vector.anchor), presentation: 'encryption' });
    const button = (label: string) =>
      [...document.body.querySelectorAll('button')].find((node) => node.textContent === label);
    await act(async () => button('e2ee.verify.scan')!.click());
    expect(document.body.textContent).toContain('e2ee.verify.showMine');
    // The dialog never asks anyone to type a code back in.
    expect(document.body.querySelector('textarea')).toBeNull();
    await act(async () => button('e2ee.verify.manualSame')!.click());
    expect(document.body.textContent).toContain('e2ee.verify.result.matchTitle');
    await act(async () => button('e2ee.verify.manualDiffer')!.click());
    expect(document.body.textContent).not.toContain('e2ee.verify.result.matchTitle');
    // By eye nobody can tell which side is older: refresh first, then stop if it persists.
    expect(document.body.textContent).toContain('e2ee.verify.result.unknownTitle');
  });

  it('reads independent removal while preserving the published epoch', () => {
    const verified = appendLedgerHistory(null, page(removed), expected(vector.anchor));
    render({ history: verified, presentation: 'members' });
    expect(memberRows()).toHaveLength(2);
    act(() => root?.unmount());
    render({ history: verified, presentation: 'encryption' });
    expect(container!.textContent).toContain('e2ee.summary.removeMember');
    expect(verified.view.inspectState().epoch).toMatchObject({ number: 2, rotationRequired: true });
  });

  it('reads cloud-machine admission, rekey and revocation in the verified history', async () => {
    const owner = await vectorSigner('owner');
    const [first, rekeyed] = [testDevice(3070), testDevice(3071)];
    const records = [...vector.records];
    const admit = (device: typeof first, replaces: typeof first | null) =>
      ({
        _tag: 'AdmitCloudMachine',
        keyBundle: device.bundle,
        possessionDigest: Result.getOrThrow(Bytes.possessionDigest(new Uint8Array(32).fill(70))),
        machineId: 'cloud-runner',
        replaces: replaces ? replaces.deviceId : null,
      }) as const;
    records.push(await appendVectorRecord(records, owner, admit(first, null)));
    records.push(await appendVectorRecord(records, owner, admit(rekeyed, first)));
    const epoch = appendLedgerHistory(
      null,
      page(records),
      expected(vector.anchor)
    ).view.inspectState().epoch.number;
    records.push(
      await appendUnsupportedRecord(records, owner, [
        16,
        rekeyed.deviceId.toBytes(),
        epoch + 1,
        new Uint8Array(32).fill(0x71),
        new Uint8Array(72).fill(0x72),
      ])
    );
    const verified = appendLedgerHistory(null, page(records), expected(vector.anchor));
    expect(verified.view.inspectState().cloudMachines.size).toBe(0);
    expect(
      ledgerOverview(verified)
        .events.slice(-3)
        .map((event) => event.type)
    ).toEqual(['admitCloudMachine', 'admitCloudMachine', 'revokeCloudMachineAndPublishEpoch']);
    render({ history: verified, presentation: 'encryption' });
    for (const key of [
      'e2ee.summary.admitCloudMachine',
      'e2ee.summary.rekeyCloudMachine',
      'e2ee.summary.revokeCloudMachineAndPublishEpoch',
    ])
      expect(container!.textContent).toContain(key);
  });

  it('keeps a key update that failed after a removal on the console, with a retry that replaces the key', async () => {
    const before = history(vector.anchor);
    const after = appendLedgerHistory(null, page(removed), expected(vector.anchor));
    const remaining = new Set(ledgerOverview(after).members.map((member) => member.membershipId));
    const target = ledgerOverview(before).members.find(
      (member) => !remaining.has(member.membershipId)
    )!;
    expect(target.role).not.toBe('owner');
    const workspace = { removed: [] as string[], keyReplaced: 0, keyFailures: 0 };
    // Like the Members page: a management result reloads the verified ledger, and
    // no member controls are offered while it reloads.
    let failRetry!: (code: string) => void;
    const retryFailure = new Promise<string>((resolve) => {
      failRetry = resolve;
    });
    function Console() {
      const [state, setState] = useState<{ history: VerifiedLedgerHistory; loading: boolean }>({
        history: before,
        loading: false,
      });
      const management = state.loading
        ? undefined
        : {
            actorRole: 'owner' as const,
            remove: async (membershipId: string) => {
              workspace.removed.push(membershipId);
              setState({ history: after, loading: true });
              await Promise.resolve();
              setState({ history: after, loading: false });
            },
            setRole: async () => {},
            rotate: async () => {
              if (workspace.keyFailures > 0) {
                workspace.keyFailures -= 1;
                if (workspace.keyFailures === 0) {
                  const code = await retryFailure;
                  throw Object.assign(new Error('Connection interrupted'), { code });
                }
                throw new Error('e2ee_restart-required');
              }
              workspace.keyReplaced += 1;
            },
          };
      return (
        <E2eeWorkspaceControlPage
          workspaceId="w"
          presentation="members"
          history={state.history}
          loading={state.loading}
          failure={null}
          memberManagement={management}
          diagnostics={() => '{}'}
          onRepairLocal={vi.fn()}
          onResetProgress={vi.fn()}
          onLoadMore={vi.fn()}
          onRefresh={vi.fn()}
          onBack={vi.fn()}
        />
      );
    }
    const notice = () => document.querySelector('[data-testid="e2ee-member-rotate-failed"]');
    const removeTarget = async (keyFailures: number) => {
      workspace.keyFailures = keyFailures;
      act(() => root?.unmount());
      container?.remove();
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      act(() => root!.render(withTestI18n(<Console />, testI18n)));
      await act(async () =>
        (
          document.querySelector(
            `[data-testid="e2ee-member-manage"][data-membership-id="${target.membershipId}"]`
          ) as HTMLButtonElement
        ).click()
      );
      await act(async () =>
        (document.querySelector('[data-testid="e2ee-member-remove"]') as HTMLElement).click()
      );
      await act(async () =>
        (
          document.querySelector('[data-testid="e2ee-member-remove-confirm"]') as HTMLButtonElement
        ).click()
      );
      expect(
        document.querySelector(
          `[data-testid="e2ee-member"][data-membership-id="${target.membershipId}"]`
        )
      ).toBeNull();
    };

    // Removal and key update both succeed: nothing extra is shown.
    await removeTarget(0);
    expect(workspace.keyReplaced).toBe(1);
    expect(notice()).toBeNull();

    // The removal commits, the key update fails, and the row is gone: the console
    // still says so in place of the generic hint, and its retry replaces the key.
    await removeTarget(2);
    expect(workspace.removed).toHaveLength(2);
    expect(notice()?.textContent).toContain('e2ee.members.rotateFailed');
    expect(document.body.textContent).not.toContain('e2ee.members.failed');
    expect(document.body.textContent).not.toContain('e2ee.members.rotationHint');
    const retry = () =>
      document.querySelector('[data-testid="e2ee-member-rotate-retry"]') as HTMLButtonElement;
    await act(async () => retry().click());
    expect(notice()?.textContent).toContain('e2ee.members.rotateRetrying');
    expect(retry().disabled).toBe(true);
    await act(async () => failRetry('network'));
    expect(notice()?.textContent).toContain('e2ee.members.rotateError.network');
    await act(async () => retry().click());
    expect(workspace.keyReplaced).toBe(2);
    expect(notice()).toBeNull();
  });

  it('reports a refused removal as a toast once the members page was left', async () => {
    const before = history(vector.anchor);
    const target = ledgerOverview(before).members.find((m) => m.role !== 'owner')!;
    let refuse!: (error: Error) => void;
    const remove = () => new Promise<void>((_, reject) => (refuse = reject));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeWorkspaceControlPage
            workspaceId="w"
            presentation="members"
            history={before}
            loading={false}
            failure={null}
            memberManagement={{ actorRole: 'owner', remove, setRole: async () => {} }}
            diagnostics={() => '{}'}
            onRepairLocal={vi.fn()}
            onResetProgress={vi.fn()}
            onLoadMore={vi.fn()}
            onRefresh={vi.fn()}
            onBack={vi.fn()}
          />,
          testI18n
        )
      )
    );
    const press = (selector: string) =>
      act(async () => document.querySelector<HTMLElement>(selector)!.click());
    await press(`[data-testid="e2ee-member-manage"][data-membership-id="${target.membershipId}"]`);
    await press('[data-testid="e2ee-member-remove"]');
    await press('[data-testid="e2ee-member-remove-confirm"]');
    const reported = vi.spyOn(toastManager, 'add');
    try {
      act(() => root!.unmount());
      root = null;
      await act(async () => refuse(new Error('offline')));
      expect(reported).toHaveBeenCalledTimes(1);
      expect(String(reported.mock.calls[0]![0].title)).toContain('e2ee.members.');
    } finally {
      reported.mockRestore();
    }
  });

  it('hides the rotate checkbox and skips a second rotate() call when removalRotatesKey is true', async () => {
    const before = history(vector.anchor);
    const target = ledgerOverview(before).members.find((m) => m.role !== 'owner')!;
    const remove = vi.fn(async () => {});
    const rotate = vi.fn(async () => {});
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeWorkspaceControlPage
            workspaceId="w"
            presentation="members"
            history={before}
            loading={false}
            failure={null}
            memberManagement={{
              actorRole: 'owner',
              removalRotatesKey: true,
              remove,
              setRole: async () => {},
              rotate,
            }}
            diagnostics={() => '{}'}
            onRepairLocal={vi.fn()}
            onResetProgress={vi.fn()}
            onLoadMore={vi.fn()}
            onRefresh={vi.fn()}
            onBack={vi.fn()}
          />,
          testI18n
        )
      )
    );
    await act(async () =>
      (
        document.querySelector(
          `[data-testid="e2ee-member-manage"][data-membership-id="${target.membershipId}"]`
        ) as HTMLButtonElement
      ).click()
    );
    await act(async () =>
      (document.querySelector('[data-testid="e2ee-member-remove"]') as HTMLElement).click()
    );
    expect(document.querySelector('[data-testid="e2ee-member-remove-rotate"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="e2ee-member-remove-dialog"]')?.textContent
    ).toContain('e2ee.members.removeEffectRotate');
    expect(remove).not.toHaveBeenCalled();
    await act(async () =>
      (
        document.querySelector('[data-testid="e2ee-member-remove-confirm"]') as HTMLButtonElement
      ).click()
    );
    expect(remove).toHaveBeenCalledWith(target.membershipId);
    expect(rotate).not.toHaveBeenCalled();
  });

  it('shows a key replacement running and failing with a retry, each workspace keeping its own', async () => {
    const store = createStore();
    const attempts: { workspaceId: string; fail: (code: string) => void; done: () => void }[] = [];
    const show = (workspaceId: string) =>
      act(() =>
        root!.render(
          withTestI18n(
            <Provider store={store}>
              <E2eeWorkspaceControlPage
                workspaceId={workspaceId}
                presentation="members"
                history={appendLedgerHistory(null, page(removed), expected(vector.anchor))}
                loading={false}
                failure={null}
                memberManagement={{
                  actorRole: 'owner',
                  remove: async () => {},
                  setRole: async () => {},
                  rotate: () =>
                    new Promise<void>((resolve, reject) =>
                      attempts.push({
                        workspaceId,
                        done: resolve,
                        fail: (code) => reject(Object.assign(new Error('stopped'), { code })),
                      })
                    ),
                }}
                diagnostics={() => '{}'}
                onRepairLocal={vi.fn()}
                onResetProgress={vi.fn()}
                onLoadMore={vi.fn()}
                onRefresh={vi.fn()}
                onBack={vi.fn()}
              />
            </Provider>,
            testI18n
          )
        )
      );
    const byId = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    show('w');

    act(() => byId('e2ee-rotation-required-rotate')!.click());
    expect(document.body.textContent).toContain('e2ee.members.rotateRetrying');
    expect(byId('e2ee-rotation-required-rotate')).toBeNull();
    expect(byId('e2ee-member-rotate-retry')!.disabled).toBe(true);
    act(() => byId('e2ee-member-rotate-retry')!.click());
    expect(attempts).toHaveLength(1);

    await act(async () => attempts[0]!.fail('network'));
    expect(document.body.textContent).toContain('e2ee.members.rotateError.network');
    act(() => byId('e2ee-member-rotate-retry')!.click());
    expect(attempts).toHaveLength(2);

    // Another workspace starts its own replacement; the first one's late failure is not its.
    show('other');
    expect(document.body.textContent).not.toContain('e2ee.members.rotateRetrying');
    act(() => byId('e2ee-rotation-required-rotate')!.click());
    await act(async () => attempts[1]!.fail('network'));
    expect(document.body.textContent).not.toContain('e2ee.members.rotateError.network');
    expect(byId('e2ee-member-rotate-retry')!.disabled).toBe(true);
    await act(async () => attempts[2]!.done());
    expect(document.body.textContent).not.toContain('e2ee.members.rotateRetrying');
    show('w');
    expect(document.body.textContent).toContain('e2ee.members.rotateError.network');
  });

  it('keeps the IDs for support folded away beside the security code', () => {
    render({
      history: history(vector.anchor),
      genesisHash: vector.anchor,
      presentation: 'encryption',
    });
    const ids = [...container!.querySelectorAll('details')].find((item) =>
      item.textContent?.includes(vector.anchor)
    );
    expect(ids?.open).toBe(false);
    expect(ids?.textContent).toContain('workspace-1');
  });

  it('stops at an unverifiable capability and asks for an upgrade instead of offering more', () => {
    render({ history: full });
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain(
      'e2ee.control.upgradeStop'
    );
    expect(button('e2ee.control.loadMore')).toBeUndefined();
  });
});

it('requires confirmation, carries the member incarnation, and hides forbidden member controls', async () => {
  const remove = vi.fn(async () => {}),
    setRole = async () => {
      throw new Error(
        "Error invoking remote method 'e2ee:setMemberRole': Error: e2ee_member_management_conflict"
      );
    };
  const member = {
    ordinal: 2,
    membershipId: '12'.repeat(16),
    userId: '23'.repeat(32),
    role: 'member' as const,
    devices: [],
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const show = (actorRole: 'owner' | 'admin', role: 'owner' | 'admin' | 'member') =>
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeMemberActions
            member={{ ...member, role }}
            name="Jordan"
            management={{ actorRole, remove, setRole }}
            replaceKey={async () => {}}
          />,
          testI18n
        )
      )
    );
  show('admin', 'admin');
  expect(container.querySelector('button')).toBeNull();
  show('owner', 'owner');
  expect(container.querySelector('button')).toBeNull();
  show('owner', 'member');
  await act(async () => container!.querySelector('button')!.click());
  const action = (key: string) =>
    [...document.querySelectorAll('[role="menuitem"]')].find(
      (node) => node.textContent === key
    ) as HTMLElement;
  expect(action('e2ee.members.promote')).toBeDefined();
  expect(
    document.querySelector('[data-testid="e2ee-member-role"]')?.getAttribute('data-membership-id')
  ).toBe(member.membershipId);
  await act(async () => action('e2ee.members.promote').click());
  expect(container.textContent).toContain('e2ee.members.error.conflict');
  await act(async () => container!.querySelector('button')!.click());
  await act(async () => action('e2ee.members.remove').click());
  expect(remove).not.toHaveBeenCalled();
  expect(
    document
      .querySelector('[data-testid="e2ee-member-remove-dialog"]')
      ?.getAttribute('data-membership-id')
  ).toBe(member.membershipId);
  // The dialog states what removal cannot undo before anyone confirms.
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'e2ee.members.removeEffectHistory'
  );
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
    (node) => node.textContent === 'e2ee.members.remove'
  ) as HTMLButtonElement;
  await act(async () => confirm.click());
  expect(remove.mock.calls).toEqual([[member.membershipId]]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('offers Make member and Make admin choices for a guest member', async () => {
  const member = {
    ordinal: 2,
    membershipId: '78'.repeat(16),
    userId: '89'.repeat(32),
    role: 'guest' as const,
    devices: [],
  };
  const setRole = vi.fn(async () => {});
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(() =>
    root!.render(
      withTestI18n(
        <E2eeMemberActions
          member={member}
          name="Taylor"
          management={{ actorRole: 'owner', remove: vi.fn(async () => {}), setRole }}
          replaceKey={async () => {}}
        />,
        testI18n
      )
    )
  );
  await act(async () => container!.querySelector('button')!.click());
  const makeMember = document.querySelector<HTMLElement>(
    '[data-testid="e2ee-member-role-member"]'
  )!;
  const makeAdmin = document.querySelector<HTMLElement>('[data-testid="e2ee-member-role-admin"]')!;
  expect(makeMember.textContent).toBe('e2ee.members.makeMember');
  expect(makeAdmin.textContent).toBe('e2ee.members.promote');
  await act(async () => makeMember.click());
  expect(setRole.mock.calls).toEqual([[member.membershipId, 'member']]);
});

it('lets only the owner transfer ownership, after a confirmation that states the outcome', async () => {
  const workspace = { owner: 'self' };
  const member = {
    ordinal: 2,
    membershipId: '56'.repeat(16),
    userId: '67'.repeat(32),
    role: 'admin' as const,
    devices: [] as { key: string; kind: 'personal' | 'recovery' }[],
  };
  const management = (actorRole: 'owner' | 'admin') => ({
    actorRole,
    remove: async () => {},
    setRole: async () => {},
    transfer: async (id: string) => {
      workspace.owner = id;
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const openMenu = async (actorRole: 'owner' | 'admin') => {
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeMemberActions
            member={member}
            name="Jordan"
            management={management(actorRole)}
            replaceKey={async () => {}}
          />,
          testI18n
        )
      )
    );
    const trigger = container!.querySelector('button');
    if (trigger) await act(async () => trigger.click());
  };
  await openMenu('admin');
  expect(document.querySelector('[data-testid="e2ee-member-transfer"]')).toBeNull();
  await openMenu('owner');
  await act(async () =>
    (document.querySelector('[data-testid="e2ee-member-transfer"]') as HTMLElement).click()
  );
  expect(workspace.owner).toBe('self');
  const confirmation = document.querySelector('[role="dialog"]')?.textContent ?? '';
  // The confirmation describes the transfer, not a removal.
  expect(confirmation).toContain('e2ee.members.transferNeedsPersonal');
  const blocked = document.querySelector(
    '[data-testid="e2ee-member-transfer-confirm"]'
  ) as HTMLButtonElement;
  expect(blocked.disabled).toBe(true);
  await act(async () => blocked.click());
  expect(workspace.owner).toBe('self');
  member.devices.push({ key: '78'.repeat(32), kind: 'personal' });
  await openMenu('owner');
  expect(confirmation).not.toContain('e2ee.members.removeLead');
  expect(confirmation).toContain('e2ee.members.transferEffectOwner');
  expect(confirmation).toContain('e2ee.members.transferEffectYou');
  await act(async () =>
    (
      document.querySelector('[data-testid="e2ee-member-transfer-confirm"]') as HTMLButtonElement
    ).click()
  );
  expect(workspace.owner).toBe(member.membershipId);
  expect(document.querySelector('[data-testid="e2ee-member-transfer-dialog"]')).toBeNull();
});

describe.each([
  ['en', en],
  ['zh_CN', zhCN],
] as const)('ownership transfer billing advice (%s)', (language, copy) => {
  it.each([
    ['workspace_transfer_active_subscription', 'workspace.transfer.errors.activeSubscription'],
    ['workspace_transfer_payment_required', 'workspace.transfer.errors.paymentRequired'],
  ] as const)(
    'renders actionable advice in ordinary and encrypted dialogs for %s',
    async (code, key) => {
      const i18n = createTestI18n({ language });
      i18n.addResourceBundle(language, 'translation', copy);
      const failure = new ConvexError({ code });
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      await act(async () =>
        root!.render(
          withTestI18n(
            <WorkspaceOwnershipTransfer
              workspaceName="Synthetic"
              currentUserId="self"
              members={[
                {
                  id: 'member',
                  userId: 'other',
                  role: 'member',
                  user: { id: 'other', name: 'Jordan', email: 'jordan@example.test' },
                },
              ]}
              onTransfer={async () => {
                throw failure;
              }}
            />,
            i18n
          )
        )
      );
      await act(async () => (container!.querySelector('button') as HTMLButtonElement).click());
      await act(async () => (document.querySelector('[role="combobox"]') as HTMLElement).click());
      await act(async () => (document.querySelector('[role="option"]') as HTMLElement).click());
      const input = document.querySelector('input[id$="-confirm"]') as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          'Synthetic'
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });

      const confirm = [...document.querySelectorAll('button')].find(
        (button) => button.textContent === i18n.t('workspace.transfer.confirm')
      )!;
      expect(confirm.disabled).toBe(false);
      const addToast = vi.spyOn(toastManager, 'add');
      await act(async () => confirm.click());
      const reported = addToast.mock.lastCall?.[0];
      addToast.mockRestore();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(reported?.title).toBe(copy[key]);
      await act(async () => root!.render(null));

      await act(async () =>
        root!.render(
          withTestI18n(
            <E2eeMemberActions
              name="Jordan"
              member={{
                ordinal: 2,
                membershipId: '56'.repeat(16),
                userId: '67'.repeat(32),
                role: 'admin',
                devices: [{ key: '78'.repeat(32), kind: 'personal' }],
              }}
              management={{
                actorRole: 'owner',
                remove: async () => {},
                setRole: async () => {},
                transfer: async () => {
                  throw language === 'en'
                    ? new Error(`e2ee_${code}`)
                    : new Error('native management failed', { cause: failure });
                },
              }}
              replaceKey={async () => {}}
            />,
            i18n
          )
        )
      );
      await act(async () => (container!.querySelector('button') as HTMLButtonElement).click());
      await act(async () =>
        (document.querySelector('[data-testid="e2ee-member-transfer"]') as HTMLElement).click()
      );
      await act(async () =>
        (
          document.querySelector(
            '[data-testid="e2ee-member-transfer-confirm"]'
          ) as HTMLButtonElement
        ).click()
      );
      expect(document.querySelector('[data-testid="e2ee-member-transfer-dialog"]')).toBeNull();
      expect(container!.textContent).toContain(copy[key]);
    }
  );
});

describe('QR camera', () => {
  const mount = async (getUserMedia: (constraints: MediaStreamConstraints) => Promise<unknown>) => {
    const { useQrCamera } = await import('../src/components/pages/e2ee-ledger-verification');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    const states: string[] = [];
    function Probe() {
      const { video, state } = useQrCamera(true, () => {});
      states.push(state);
      return <video ref={video} />;
    }
    const host = document.createElement('div');
    document.body.append(host);
    const probeRoot = createRoot(host);
    await act(async () => probeRoot.render(withTestI18n(<Probe />, testI18n)));
    for (let turn = 0; turn < 5; turn++) await act(async () => {});
    return {
      states,
      unmount: async () => {
        await act(async () => probeRoot.unmount());
        host.remove();
        delete (navigator as { mediaDevices?: unknown }).mediaDevices;
      },
    };
  };
  const failure = (name: string) => Object.assign(new Error(name), { name });

  it('never asks a camera that was denied a second time', async () => {
    const asked: MediaStreamConstraints[] = [];
    const probe = await mount(async (constraints) => {
      asked.push(constraints);
      throw failure('NotAllowedError');
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.video).toMatchObject({
      facingMode: { ideal: 'environment' },
      width: { ideal: 720 },
    });
    expect(probe.states.at(-1)).toBe('denied');
    await probe.unmount();
  });

  it('retries with plain video only when the rear-camera request cannot be met', async () => {
    const asked: MediaStreamConstraints[] = [];
    const probe = await mount(async (constraints) => {
      asked.push(constraints);
      throw failure(asked.length === 1 ? 'OverconstrainedError' : 'NotReadableError');
    });
    expect(asked.map((constraints) => constraints.video)).toEqual([
      expect.objectContaining({ facingMode: { ideal: 'environment' } }),
      true,
    ]);
    expect(probe.states.at(-1)).toBe('unavailable');
    await probe.unmount();
  });
});

describe('E2eeLostAccess delete confirmation guardrail', () => {
  it('never enables delete confirmation when workspaceName is empty or whitespace', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const submit = vi.fn().mockResolvedValue(undefined);
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeLostAccess
            workspaceId="ws-empty"
            workspaceName=""
            accountRole="owner"
            removal={{
              submit,
              listed: async () => true,
              refresh: () => {},
            }}
            onBackToWorkspaces={() => {}}
            onRemoved={() => {}}
          />,
          testI18n
        )
      )
    );
    const deleteBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-lost-access-delete"]'
    );
    expect(deleteBtn).not.toBeNull();
    act(() => deleteBtn!.click());
    const confirmSubmit = container.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-lost-access-submit"]'
    );
    expect(confirmSubmit).not.toBeNull();
    expect(confirmSubmit!.disabled).toBe(true);
    act(() => confirmSubmit!.click());
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('E2eeWorkspaceControlPage without WebAssembly', () => {
  it('shows WebAssembly and Lockdown Mode guidance when WebAssembly is unavailable', () => {
    render({
      failure: { kind: 'wasm-unavailable', code: 'e2ee_wasm_unavailable' },
      onCheckForUpdates: vi.fn(),
    });
    const alert = container!.querySelector('[data-failure-kind="wasm-unavailable"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('e2ee.failure.wasmUnavailable.title');
    expect(alert!.textContent).toContain('e2ee.failure.wasmUnavailable.body');
    expect(alert!.querySelector('[data-failure-action="refresh"]')).toBeNull();
    expect(alert!.querySelector('[data-failure-action="update"]')).toBeNull();
  });

  it('advises a recovery backup for the encrypted type before one is created', async () => {
    const i18n = createTestI18n();
    i18n.addResourceBundle('en', 'translation', en);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeWorkspaceCreationOption
            selected={false}
            supported
            disabled={false}
            paidRequired={false}
            onChange={() => {}}
          />,
          i18n
        )
      )
    );
    expect(document.body.textContent).not.toContain('Set up a backup');
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[aria-label="About Workspace access"]')!.click()
    );
    expect(document.body.textContent).toMatch(
      /encrypted workspace.*recovery backup.*Set up a backup right after creating/
    );
  });

  it('shows WebAssembly guidance card on encrypted workspace creation when WebAssembly is unavailable', () => {
    setXWingHpkeWasmEnabled(false);
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() =>
        root!.render(
          withTestI18n(
            <E2eeWorkspaceCreationOption
              selected
              supported
              disabled={false}
              paidRequired={false}
              onChange={() => {}}
            />,
            createTestI18n({ keyLabels: true })
          )
        )
      );
      const card = container.querySelector('[data-testid="e2ee-wasm-unavailable-card"]');
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain('e2ee.failure.wasmUnavailable.title');
      expect(card!.textContent).toContain('e2ee.failure.wasmUnavailable.body');
    } finally {
      setXWingHpkeWasmEnabled(true);
    }
  });
});

describe('distinct recoverable control failures and P2 recovery UX', () => {
  it.each([
    ['storage', 'e2ee.failure.storage.title', 'e2ee.failure.storage.body', 'refresh'],
    [
      'identity-busy',
      'e2ee.failure.identityBusy.title',
      'e2ee.failure.identityBusy.body',
      'refresh',
    ],
    ['permissions', 'e2ee.identity.permissionsTitle', 'e2ee.identity.permissionsHelp', 'refresh'],
    [
      'protection-unavailable',
      'e2ee.failure.protectionUnavailable.title',
      'e2ee.failure.protectionUnavailable.body',
      'refresh',
    ],
    ['restart-required', 'e2ee.identity.restartTitle', 'e2ee.identity.restartHelp', undefined],
  ] as const)(
    'renders distinct card for %s without re-pair/reset guidance',
    (kind, title, body, action) => {
      render({ failure: { kind, code: `e2ee_${kind}` } });
      const alert = container!.querySelector(`[data-failure-kind="${kind}"]`);
      expect(alert).not.toBeNull();
      expect(alert!.textContent).toContain(title);
      expect(alert!.textContent).toContain(body);
      expect(alert!.textContent).not.toContain('e2ee.failure.identity.title');
      expect(alert!.querySelector('[data-failure-action="devices"]')).toBeNull();
      expect(alert!.querySelector('[data-failure-action="recovery"]')).toBeNull();
      if (action) {
        expect(alert!.querySelector(`[data-failure-action="${action}"]`)).not.toBeNull();
      } else {
        expect(alert!.querySelector('[data-failure-action="refresh"]')).toBeNull();
      }
    }
  );

  it('never offers client reset in E2eeIdentityRecovery on e2ee_conflict', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        withTestI18n(
          <E2eeIdentityRecovery
            workspaceId="ws-conflict"
            error="e2ee_conflict"
            runtime={{ resetIdentity: vi.fn(), resetLocalAgent: vi.fn() }}
            onReset={() => {}}
          />,
          testI18n
        )
      )
    );
    expect(container.textContent).toBe('');
  });

  it('reads structured error code in E2eeLostAllRecovery', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        withTestI18n(
          <E2eeLostAllRecovery
            workspaceId="ws-1"
            passkeyAvailable={false}
            restore={async () => {
              throw Object.assign(new Error('opaque failure'), {
                code: 'e2ee_recovery_missing',
              });
            }}
            onRecovered={() => {}}
          />,
          testI18n
        )
      )
    );
    const input = container.querySelector(
      '[data-testid="e2ee-lost-all-password"]'
    ) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'twelve-chars-pass'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      button('e2ee.lostAll.continue')!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('e2ee.lostAll.missing');
  });

  it('puts server refusal detail inside E2eeDiagnosticCode and adds Check again when role is unknown', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const refresh = vi.fn();
    await act(async () =>
      root!.render(
        withTestI18n(
          <E2eeLostAccess
            workspaceId="ws-unknown-role"
            workspaceName="Beta"
            accountRole={undefined}
            removal={{
              submit: async () => {},
              listed: async () => true,
              refresh,
            }}
            onBackToWorkspaces={() => {}}
            onRemoved={() => {}}
          />,
          testI18n
        )
      )
    );
    const checkAgain = container.querySelector(
      '[data-testid="e2ee-lost-access-check-again"]'
    ) as HTMLButtonElement;
    expect(checkAgain).not.toBeNull();
    expect(checkAgain.textContent).toBe('e2ee.failure.action.refresh');
    await act(async () => checkAgain.click());
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () =>
      root!.render(
        withTestI18n(
          <E2eeLostAccess
            workspaceId="ws-refused"
            workspaceName="Beta"
            accountRole="owner"
            removal={{
              submit: async () => {
                throw {
                  status: 402,
                  code: 'billing_past_due',
                  message: 'Raw server invoice error',
                };
              },
              listed: async () => true,
              refresh: vi.fn(),
            }}
            onBackToWorkspaces={() => {}}
            onRemoved={() => {}}
          />,
          testI18n
        )
      )
    );
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('[data-testid="e2ee-lost-access-delete"]')!
        .click()
    );
    const nameInput = container.querySelector('#e2ee-lost-access-name') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        nameInput,
        'Beta'
      );
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="e2ee-lost-access-submit"]')!
        .click();
      await Promise.resolve();
    });
    const refused = container.querySelector('[data-testid="e2ee-lost-access-refused"]')!;
    expect(refused.textContent).toContain('e2ee.lostAccess.refused.billing');
    expect(refused.querySelector('details code')?.textContent).toBe('billing_past_due');
    expect(refused.querySelector('details')?.open).toBe(false);
  });

  it('distinguishes network errors from replay mismatches in E2eeLedgerAudit', async () => {
    const vector = ledgerVector;
    const history = appendLedgerHistory(
      null,
      {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        checkpoint: { headHash: vector.records[0]!.hash, length: 1 },
        startIndex: 0,
        nextCursor: null,
        recordsHex: [vector.records[0]!.hex],
      },
      { workspaceId: 'w', genesisHash: vector.anchor, localPin: vector.anchor }
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () =>
      root!.render(
        withTestI18n(
          <E2eeLedgerAudit
            workspaceId="w"
            history={history}
            read={async () => {
              throw new TypeError('Failed to fetch');
            }}
          />,
          testI18n
        )
      )
    );
    await act(async () => {
      button('e2ee.audit.start')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-audit-phase="network-error"]')?.textContent).toContain(
      'e2ee.audit.networkError'
    );
    expect(container.querySelector('details code')).toBeNull();

    await act(async () =>
      root!.render(
        withTestI18n(
          <E2eeLedgerAudit
            workspaceId="w"
            history={history}
            read={async () => ({
              workspaceId: 'w',
              genesisHash: vector.anchor,
              checkpoint: { headHash: 'ff'.repeat(32), length: 1 },
              startIndex: 0,
              nextCursor: null,
              recordsHex: [vector.records[0]!.hex],
            })}
          />,
          testI18n
        )
      )
    );
    await act(async () => {
      button('e2ee.audit.start')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-audit-phase="mismatch"]')?.textContent).toContain(
      'e2ee.audit.mismatch'
    );
    expect(container.querySelector('details code')?.textContent).toBe(
      'e2ee_audit_endpoint_conflict'
    );
  });

  it('shows omitted-range placeholder, accurate toggle count, and load action for sparse snapshot history', async () => {
    const vector = ledgerVector;
    const full = appendLedgerHistory(
      null,
      {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        checkpoint: { headHash: vector.records[10]!.hash, length: 11 },
        startIndex: 0,
        nextCursor: null,
        recordsHex: vector.records.slice(0, 11).map((record) => record.hex),
      },
      { workspaceId: 'w', genesisHash: vector.anchor, localPin: vector.anchor }
    );
    const sparse = {
      ...full,
      records: [full.records[0]!, full.records[9]!, full.records[10]!],
    };
    const onLoadFullHistory = vi.fn();
    render({
      presentation: 'encryption',
      history: sparse,
      onLoadFullHistory,
    });
    const toggle = container!.querySelector('[data-testid="e2ee-history-toggle"]');
    expect(toggle?.textContent).toContain('3 / 11');
    const omitted = container!.querySelector('[data-testid="e2ee-history-omitted"]');
    expect(omitted?.getAttribute('data-omitted-range')).toBe('2–9');
    expect(omitted?.textContent).toContain('e2ee.control.omittedRecords');
    const loadBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-history-load-full"]'
    );
    expect(loadBtn).not.toBeNull();
    act(() => {
      loadBtn!.click();
    });
    expect(onLoadFullHistory).toHaveBeenCalledTimes(1);

    // Once all records are present, no omitted row is rendered and toggle shows total.
    render({
      presentation: 'encryption',
      history: full,
    });
    expect(container!.querySelector('[data-testid="e2ee-history-omitted"]')).toBeNull();
    expect(container!.querySelector('[data-testid="e2ee-history-toggle"]')?.textContent).toContain(
      '11'
    );
    expect(
      container!.querySelector('[data-testid="e2ee-history-toggle"]')?.textContent
    ).not.toContain('3 / 11');
  });

  it('passes verified full history to onVerified when E2eeLedgerAudit succeeds', async () => {
    const vector = ledgerVector;
    const full = appendLedgerHistory(
      null,
      {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        checkpoint: { headHash: vector.records[10]!.hash, length: 11 },
        startIndex: 0,
        nextCursor: null,
        recordsHex: vector.records.slice(0, 11).map((record) => record.hex),
      },
      { workspaceId: 'w', genesisHash: vector.anchor, localPin: vector.anchor }
    );
    const onVerified = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        withTestI18n(
          <E2eeLedgerAudit
            workspaceId="w"
            history={full}
            read={async () => ({
              workspaceId: 'w',
              genesisHash: vector.anchor,
              checkpoint: { headHash: vector.records[10]!.hash, length: 11 },
              startIndex: 0,
              nextCursor: null,
              recordsHex: vector.records.slice(0, 11).map((record) => record.hex),
            })}
            onVerified={onVerified}
          />,
          testI18n
        )
      )
    );
    await act(async () => {
      button('e2ee.audit.start')!.click();
      await Promise.resolve();
    });
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(onVerified.mock.calls[0]![0].records).toHaveLength(11);
  });
});

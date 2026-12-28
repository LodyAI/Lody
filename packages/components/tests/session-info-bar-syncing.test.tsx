// @vitest-environment jsdom
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { Tooltip } from '@lody/ui/tooltip';
import { Provider, createStore } from 'jotai';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLodyMachinePresenceKey,
  getServerNow,
  SESSION_GOAL_COMMANDS,
  type LodyPresenceInstanceId,
  type MachineId,
  type MessageQueueItem,
  type RoostHistorySyncState,
  type SessionGoalMessage,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { toastManager } from '../src/lib/toast';
import { setLodyPresenceStatesAtom } from '../src/atoms/presence';
import { DraftSessionChatInterface } from '../src/components/sessions/draft-session-chat-interface';
import { MessageQueueDisplay } from '../src/components/sessions/message-queue';
import { SessionInfoBar } from '../src/components/sessions/session-info-bar';
import type { SessionMachineInfo } from '../src/components/sessions/session-machine-info';
import { SessionStatusStrip } from '../src/components/sessions/session-status-strip';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '../src/hooks/use-authenticated-convex';
import { createDraftSessionTab } from '../src/lib/session-draft-tabs';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** A context-less chat session: every cluster/stage item absent. */
const CONTEXT_LESS_PROPS = {
  status: null,
  projectName: null,
  branch: null,
  workspaceLocation: null,
  pr: null,
  diffStat: null,
} as const;

const ACTIVE_GOAL: SessionGoalMessage = {
  type: 'goal',
  threadId: 'thread-1',
  objective: 'Ship the ACP update',
  status: 'active',
};

const MACHINE: SessionMachineInfo = {
  machineId: 'machine-1' as SessionMachineInfo['machineId'],
  name: 'MacBook-Pro.local',
  ownerName: 'Maya Chen',
  isOwn: false,
  isCurrent: false,
  onlineStatus: 'online',
};

describe('SessionInfoBar ambient information', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows Roost history status only when there is something to report', () => {
    const renderSync = (historySync: RoostHistorySyncState) =>
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar {...CONTEXT_LESS_PROPS} historySync={historySync} />,
            testI18n
          )
        )
      );
    for (const historySync of [
      { source: 'machine', phase: 'idle' },
      { source: 'streams', phase: 'ready' },
    ] as const) {
      renderSync(historySync);
      expect(container.textContent).toBe('');
      expect(container.querySelector('[role="status"]')).toBeNull();
    }
    renderSync({ source: 'machine', phase: 'pending' });
    const pending = container.querySelector('[role="status"]')?.textContent;
    expect(pending).toBe('Waiting for cloud publication');
    renderSync({ source: 'streams', phase: 'ready', newerVersionPending: true });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Showing the previous version'
    );
    expect(container.textContent).not.toContain('History from');
  });

  it.each([false, true])(
    'opens zero-line changes by file count and keeps mixed text totals (compact=%s)',
    (compact) => {
      function Harness({ diff }: { diff: { add: number; del: number; files?: number } }) {
        const [open, setOpen] = useState(false);
        return (
          <>
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              compactMachineInfo={compact}
              diffStat={diff}
              onOpenAllChanges={() => setOpen(true)}
            />
            {open ? (
              <div role="region" aria-label="Workspace changes">
                image.bin
              </div>
            ) : null}
          </>
        );
      }
      act(() =>
        root.render(withTestI18n(<Harness diff={{ add: 0, del: 0, files: 2 }} />, testI18n))
      );
      const entry = container.querySelector<HTMLButtonElement>('button[aria-label="All Changes"]');
      expect(entry?.textContent).toBe('2 files');
      expect(entry?.disabled).toBe(false);
      act(() =>
        root.render(withTestI18n(<Harness diff={{ add: 0, del: 0, files: 3 }} />, testI18n))
      );
      expect(container.querySelector('button[aria-label="All Changes"]')?.textContent).toBe(
        '3 files'
      );
      act(() => entry!.click());
      expect(container.querySelector('[aria-label="Workspace changes"]')?.textContent).toBe(
        'image.bin'
      );
      act(() =>
        root.render(withTestI18n(<Harness diff={{ add: 3, del: 1, files: 2 }} />, testI18n))
      );
      expect(container.querySelector('button[aria-label="All Changes"]')?.textContent).toBe('+3−1');
      act(() =>
        root.render(withTestI18n(<Harness diff={{ add: 3, del: 1, files: 0 }} />, testI18n))
      );
      expect(container.querySelector('button[aria-label="All Changes"]')).toBeNull();
      act(() => root.render(withTestI18n(<Harness diff={{ add: 3, del: 1 }} />, testI18n)));
      expect(container.querySelector('button[aria-label="All Changes"]')?.textContent).toBe('+3−1');
    }
  );

  it('says Syncing while a cached conversation catches up, and hides for a null status', () => {
    act(() => {
      root.render(
        withTestI18n(<SessionInfoBar {...CONTEXT_LESS_PROPS} syncStatus="updating" />, testI18n)
      );
    });
    expect(container.querySelector('[data-sync-indicator]')?.textContent).toContain('Syncing');

    // An explicit null status wins over the legacy flag: nothing to announce.
    act(() => {
      root.render(
        withTestI18n(<SessionInfoBar {...CONTEXT_LESS_PROPS} syncing syncStatus={null} />, testI18n)
      );
    });
    expect(container.textContent).toBe('');
  });

  it.each([false, true])(
    'chooses either simulator from one popover (compact=%s)',
    (compactMachineInfo) => {
      const openIos = vi.fn();
      const openAndroid = vi.fn();
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              compactMachineInfo={compactMachineInfo}
              onOpenIosSimulator={openIos}
              onOpenAndroidEmulator={openAndroid}
            />,
            testI18n
          )
        )
      );
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="iOS Simulator / Android Emulator"]'
      );
      expect(trigger).not.toBeNull();
      expect(container.querySelectorAll('button')).toHaveLength(1);
      for (const label of ['Android Emulator', 'iOS Simulator']) {
        act(() => trigger!.click());
        const dialog = document.body.querySelector('[role="dialog"]');
        expect(dialog).not.toBeNull();
        const option = Array.from(dialog!.querySelectorAll('button')).find(
          (button) => button.textContent === label
        );
        expect(option).toBeDefined();
        act(() => option!.click());
        expect(trigger!.getAttribute('aria-expanded')).toBe('false');
        expect(openAndroid).toHaveBeenCalledTimes(1);
        expect(openIos).toHaveBeenCalledTimes(label === 'iOS Simulator' ? 1 : 0);
      }
    }
  );

  it('shows the execution target alone while keeping owner details out of the resting bar', () => {
    act(() =>
      root.render(
        withTestI18n(<SessionInfoBar {...CONTEXT_LESS_PROPS} machine={MACHINE} />, testI18n)
      )
    );
    expect(container.textContent).toBe(MACHINE.name);
    const surface = container.querySelector('[data-info-bar-surface]');
    expect(surface).not.toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(document.body.textContent).not.toContain('Maya Chen');
    act(() => container.querySelector<HTMLButtonElement>('button')!.click());
    expect(document.body.textContent).toContain('Machine owner');
    expect(document.body.textContent).toContain('Maya Chen');
    expect(document.body.textContent).toContain('Another device');
    expect(document.body.textContent).toContain('Online');
  });

  it('opens full machine details from the mobile icon without guessing the local device', () => {
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            machine={{ ...MACHINE, isCurrent: undefined }}
            compactMachineInfo
          />,
          testI18n
        )
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Machine details: ${MACHINE.name}"]`
    )!;
    expect(trigger).not.toBeNull();
    expect(container.textContent).toBe('');
    expect(document.body.textContent).not.toContain('Maya Chen');
    act(() => trigger.click());
    const card = document.body.querySelector('[role="dialog"]')!;
    expect(card.textContent).toContain(MACHINE.name);
    expect(card.textContent).toContain('Maya Chen');
    expect(card.textContent).toContain('Online');
    expect(card.textContent).not.toContain('This device');
    expect(card.textContent).not.toContain('Another device');
  });

  it.each([
    { layout: 'desktop', compact: false },
    { layout: 'mobile', compact: true },
  ])('keeps the machine accessible as other items take the stage on $layout', ({ compact }) => {
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            status={null}
            machine={MACHINE}
            compactMachineInfo={compact}
            projectName="LodyAI/Lody"
          />,
          testI18n
        )
      )
    );
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            status={null}
            machine={MACHINE}
            compactMachineInfo={compact}
            projectName="LodyAI/Lody"
            goal={ACTIVE_GOAL}
          />,
          testI18n
        )
      )
    );
    expect(
      container.querySelector(`button[aria-label="Machine details: ${MACHINE.name}"]`)
    ).not.toBeNull();
    if (!compact) expect(container.textContent).toContain(MACHINE.name);
    expect(container.textContent).toContain(ACTIVE_GOAL.objective);
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="LodyAI/Lody"]')!.click()
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Machine details: ${MACHINE.name}"]`
    )!;
    expect(trigger).not.toBeNull();
    if (!compact) expect(container.textContent).toContain(MACHINE.name);
    expect(container.textContent).toContain('LodyAI/Lody');
    expect(container.textContent).not.toContain('Maya Chen');
    act(() => trigger.click());
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Maya Chen');
  });

  it.each(['offline', 'unknown'] as const)(
    'keeps identity available with %s presence',
    (onlineStatus) => {
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              machine={{ ...MACHINE, ownerName: null, onlineStatus }}
            />,
            testI18n
          )
        )
      );
      expect(container.textContent).toBe(MACHINE.name);
      act(() => container.querySelector<HTMLButtonElement>('button')!.click());
      expect(document.body.textContent).toContain('Unknown owner');
      expect(document.body.textContent).toContain(
        onlineStatus === 'offline' ? 'Offline' : 'Status unavailable'
      );
      if (onlineStatus === 'unknown') expect(document.body.textContent).not.toContain('Offline');
    }
  );

  it.each([
    { layout: 'desktop', compact: false },
    { layout: 'mobile', compact: true },
  ])(
    'closes the old machine card on target change and clears missing metadata on $layout',
    ({ compact }) => {
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              machine={MACHINE}
              compactMachineInfo={compact}
            />,
            testI18n
          )
        )
      );
      act(() => container.querySelector<HTMLButtonElement>('button')!.click());
      expect(document.body.textContent).toContain('Maya Chen');
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              compactMachineInfo={compact}
              machine={{
                ...MACHINE,
                machineId: 'machine-2' as SessionMachineInfo['machineId'],
                name: 'Build Server',
                isOwn: true,
                isCurrent: true,
              }}
            />,
            testI18n
          )
        )
      );
      expect(container.textContent).toBe(compact ? '' : 'Build Server');
      expect(
        container.querySelector('button[aria-label="Machine details: Build Server"]')
      ).not.toBeNull();
      expect(document.body.textContent).not.toContain('Maya Chen');
      act(() => container.querySelector<HTMLButtonElement>('button')!.click());
      expect(document.body.textContent).toContain('You');
      expect(document.body.textContent).toContain('This device');
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar {...CONTEXT_LESS_PROPS} machine={null} compactMachineInfo={compact} />,
            testI18n
          )
        )
      );
      expect(container.textContent).toBe('');
      expect(container.querySelector('button')).toBeNull();
      expect(document.body.textContent).not.toContain('Build Server');
    }
  );

  it('keeps a neutral goal read-only when no commands are supported', () => {
    act(() => {
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            goal={ACTIVE_GOAL}
            goalCommands={[]}
            onGoalCommand={vi.fn()}
          />,
          testI18n
        )
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Goal"]')?.click());

    expect(document.body.textContent).not.toContain('Pause');
    expect(document.body.textContent).not.toContain('Clear');
  });

  it('shows and dispatches Resume for a blocked Codex goal', () => {
    const blockedGoal: SessionGoalMessage = { ...ACTIVE_GOAL, status: 'blocked' };
    const onGoalCommand = vi.fn();
    act(() => {
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            goal={blockedGoal}
            goalCommands={SESSION_GOAL_COMMANDS}
            onGoalCommand={onGoalCommand}
          />,
          testI18n
        )
      );
    });

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Goal"]')?.click());
    const resumeButton = Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent === 'Resume'
    );
    expect(resumeButton).toBeDefined();

    act(() => resumeButton?.click());
    expect(onGoalCommand).toHaveBeenCalledWith('resume', blockedGoal);
  });

  it.each([false, true])(
    'shows CPU, memory, and disk usage inside the opened machine card (compact=%s)',
    (compact) => {
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              compactMachineInfo={compact}
              machine={{
                ...MACHINE,
                resources: { cp: 340, cc: 14, mu: 184, mt: 360, df: 4120, dt: 10240 },
              }}
            />,
            testI18n
          )
        )
      );

      expect(container.textContent).not.toContain('24%');
      expect(container.textContent).not.toContain('51%');
      expect(container.textContent).not.toContain('412G free');

      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            `button[aria-label="Machine details: ${MACHINE.name}"]`
          )!
          .click()
      );
      const card = document.body.querySelector('[role="dialog"]')!;
      expect(card.querySelector('[role="separator"]')).not.toBeNull();
      expect(card.querySelector('[aria-label="CPU usage 340% across 14 cores"]')?.textContent).toBe(
        '24%'
      );
      expect(card.querySelector('[aria-label="Memory used: 18.4/36G"]')?.textContent).toBe('51%');
      expect(card.querySelector('[aria-label="Disk available: 412G/1T"]')?.textContent).toBe(
        '412G free'
      );
    }
  );

  it('renders CPU and memory cleanly when disk metrics are omitted', () => {
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            machine={{ ...MACHINE, resources: { cp: 200, cc: 8, mu: 90, mt: 160 } }}
          />,
          testI18n
        )
      )
    );

    act(() => container.querySelector<HTMLButtonElement>('button')!.click());
    const card = document.body.querySelector('[role="dialog"]')!;
    expect(card.querySelector('[role="separator"]')).not.toBeNull();
    expect(card.querySelector('[aria-label="CPU usage 200% across 8 cores"]')?.textContent).toBe(
      '25%'
    );
    expect(card.querySelector('[aria-label="Memory used: 9/16G"]')?.textContent).toBe('56%');
    expect(card.querySelector('[aria-label^="Disk available"]')).toBeNull();
  });

  it('hides machine resources when offline, unavailable, asleep cloud, or null', () => {
    const resources = { cp: 340, cc: 14, mu: 184, mt: 360, df: 4120, dt: 10240 };
    const cases: SessionMachineInfo[] = [
      { ...MACHINE, onlineStatus: 'offline', resources },
      { ...MACHINE, onlineStatus: 'unknown', resources },
      {
        ...MACHINE,
        onlineStatus: 'online',
        cloud: {
          shape: 'b-16',
          region: 'ap-southeast-1',
          displayState: 'asleep',
          provisionStage: null,
        },
        resources,
      },
      { ...MACHINE, onlineStatus: 'online', resources: null },
    ];

    for (const machine of cases) {
      act(() =>
        root.render(
          withTestI18n(<SessionInfoBar {...CONTEXT_LESS_PROPS} machine={machine} />, testI18n)
        )
      );
      act(() => container.querySelector<HTMLButtonElement>('button')!.click());
      const card = document.body.querySelector('[role="dialog"]')!;
      expect(card.querySelector('[role="separator"]')).toBeNull();
      expect(card.querySelector('[aria-label^="CPU usage"]')).toBeNull();
      // Close before next iteration so each case opens cleanly.
      act(() => container.querySelector<HTMLButtonElement>('button')!.click());
    }
  });

  it('reads live presence resources only while the machine card is open', () => {
    const store = createStore();
    const now = getServerNow();
    const instanceId = 'inst-live' as LodyPresenceInstanceId;
    const cloudMachineId = 'cloud-machine-live' as SessionMachineInfo['machineId'];
    const cloudInstanceId = 'inst-cloud' as LodyPresenceInstanceId;

    store.set(setLodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(MACHINE.machineId, instanceId)]: {
        kind: 'machine',
        machineId: MACHINE.machineId,
        instanceId,
        updatedAt: now,
        r: { cp: 140, cc: 14, mu: 108, mt: 360, df: 5120, dt: 10240 },
      },
      [getLodyMachinePresenceKey(cloudMachineId, cloudInstanceId)]: {
        kind: 'machine',
        machineId: cloudMachineId,
        instanceId: cloudInstanceId,
        updatedAt: now,
        r: { cp: 400, cc: 16, mu: 160, mt: 320, df: 512, dt: 10240 },
      },
    });

    act(() =>
      root.render(
        <Provider store={store}>
          {withTestI18n(<SessionInfoBar {...CONTEXT_LESS_PROPS} machine={MACHINE} />, testI18n)}
        </Provider>
      )
    );
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Presence heartbeat updates while closed keep the popover content unmounted.
    act(() =>
      store.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(MACHINE.machineId, instanceId)]: {
          kind: 'machine',
          machineId: MACHINE.machineId,
          instanceId,
          updatedAt: now + 1000,
          r: { cp: 280, cc: 14, mu: 144, mt: 360, df: 4120, dt: 10240 },
        },
        [getLodyMachinePresenceKey(cloudMachineId, cloudInstanceId)]: {
          kind: 'machine',
          machineId: cloudMachineId,
          instanceId: cloudInstanceId,
          updatedAt: now + 1000,
          r: { cp: 400, cc: 16, mu: 160, mt: 320, df: 512, dt: 10240 },
        },
      })
    );
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('button')!.click());
    const card = document.body.querySelector('[role="dialog"]')!;
    expect(card.querySelector('[aria-label="CPU usage 280% across 14 cores"]')?.textContent).toBe(
      '20%'
    );
    expect(card.querySelector('[aria-label="Memory used: 14.4/36G"]')?.textContent).toBe('40%');
    expect(card.querySelector('[aria-label="Disk available: 412G/1T"]')?.textContent).toBe(
      '412G free'
    );

    // Live updates while open refresh the mounted card.
    act(() =>
      store.set(setLodyPresenceStatesAtom, {
        [getLodyMachinePresenceKey(MACHINE.machineId, instanceId)]: {
          kind: 'machine',
          machineId: MACHINE.machineId,
          instanceId,
          updatedAt: now + 2000,
          r: { cp: 700, cc: 14, mu: 180, mt: 360, df: 3000, dt: 10240 },
        },
        [getLodyMachinePresenceKey(cloudMachineId, cloudInstanceId)]: {
          kind: 'machine',
          machineId: cloudMachineId,
          instanceId: cloudInstanceId,
          updatedAt: now + 2000,
          r: { cp: 400, cc: 16, mu: 160, mt: 320, df: 512, dt: 10240 },
        },
      })
    );
    expect(card.querySelector('[aria-label="CPU usage 700% across 14 cores"]')?.textContent).toBe(
      '50%'
    );
    expect(card.querySelector('[aria-label="Memory used: 18/36G"]')?.textContent).toBe('50%');
    expect(card.querySelector('[aria-label="Disk available: 300G/1T"]')?.textContent).toBe(
      '300G free'
    );

    // Closing unmounts the popover portal again.
    act(() => container.querySelector<HTMLButtonElement>('button')!.click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Awake Cloud Machines also read live presence resources when opened.
    act(() =>
      root.render(
        <Provider store={store}>
          {withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              machine={{
                machineId: cloudMachineId,
                name: 'Lody Cloud Machine',
                isOwn: true,
                onlineStatus: 'online',
                cloud: {
                  shape: 'b-16',
                  region: 'ap-southeast-1',
                  displayState: 'awake',
                  provisionStage: null,
                },
              }}
            />,
            testI18n
          )}
        </Provider>
      )
    );
    act(() => container.querySelector<HTMLButtonElement>('button')!.click());
    const cloudCard = document.body.querySelector('[role="dialog"]')!;
    expect(
      cloudCard.querySelector('[aria-label="CPU usage 400% across 16 cores"]')?.textContent
    ).toBe('25%');
    expect(cloudCard.querySelector('[aria-label="Memory used: 16/32G"]')?.textContent).toBe('50%');
    expect(cloudCard.querySelector('[aria-label="Disk available: 51.2G/1T"]')?.textContent).toBe(
      '51.2G free'
    );
  });

  it('offers manual Wake on sleeping cloud status chip and machine info popover and hides it when waking or awake', async () => {
    const cloudMachineId = 'cloud-machine-wake' as SessionMachineInfo['machineId'];
    const onWakeCloudMachine = vi.fn().mockResolvedValue(undefined);
    const baseCloudMachine: SessionMachineInfo = {
      machineId: cloudMachineId,
      name: 'Lody Cloud Machine',
      isOwn: true,
      onlineStatus: 'online',
      cloud: {
        shape: 'm-8',
        region: 'us-east-1',
        displayState: 'asleep',
        provisionStage: null,
      },
    };

    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            status={{
              kind: 'cloud-machine-sleeping',
              machineName: 'Lody Cloud Machine',
              machineId: cloudMachineId,
            }}
            machine={baseCloudMachine}
            onWakeCloudMachine={onWakeCloudMachine}
          />,
          testI18n
        )
      )
    );

    const statusWakeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Wake"]');
    expect(statusWakeBtn?.textContent).toBe('Wake');
    act(() => statusWakeBtn!.click());
    expect(onWakeCloudMachine).toHaveBeenCalledWith(cloudMachineId);

    const machineTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Machine details"]'
    )!;
    act(() => machineTrigger.click());
    const card = document.body.querySelector('[role="dialog"]')!;
    const popoverWakeBtn = Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Wake'
    );
    expect(popoverWakeBtn).toBeDefined();
    await act(async () => {
      popoverWakeBtn!.click();
    });
    expect(onWakeCloudMachine).toHaveBeenCalledTimes(2);
    expect(onWakeCloudMachine).toHaveBeenLastCalledWith(cloudMachineId);
    act(() => machineTrigger.click());

    // Waking and awake hide the Wake action in both the status strip and machine popover.
    for (const nextState of ['waking', 'awake'] as const) {
      act(() =>
        root.render(
          withTestI18n(
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              status={
                nextState === 'waking'
                  ? { kind: 'cloud-machine-waking', machineName: 'Lody Cloud Machine' }
                  : null
              }
              machine={{
                ...baseCloudMachine,
                cloud: { ...baseCloudMachine.cloud!, displayState: nextState },
              }}
              onWakeCloudMachine={onWakeCloudMachine}
            />,
            testI18n
          )
        )
      );
      expect(container.querySelector('button[aria-label="Wake"]')).toBeNull();
      act(() =>
        container.querySelector<HTMLButtonElement>('button[aria-label^="Machine details"]')!.click()
      );
      const openCard = document.body.querySelector('[role="dialog"]')!;
      expect(
        Array.from(openCard.querySelectorAll<HTMLButtonElement>('button')).find(
          (btn) => btn.textContent?.trim() === 'Wake'
        )
      ).toBeUndefined();
      act(() =>
        container.querySelector<HTMLButtonElement>('button[aria-label^="Machine details"]')!.click()
      );
    }
  });

  it('prevents duplicate clicks while wake is in flight and surfaces wake errors via toast across bar and standalone strip', async () => {
    const cloudMachineId = 'cloud-machine-err' as SessionMachineInfo['machineId'];
    const baseCloudMachine: SessionMachineInfo = {
      machineId: cloudMachineId,
      name: 'Lody Cloud Machine',
      isOwn: true,
      onlineStatus: 'online',
      cloud: {
        shape: 'm-4',
        region: 'iad',
        displayState: 'asleep',
        provisionStage: null,
      },
    };
    const toastSpy = vi.spyOn(toastManager, 'add');

    let resolveWake!: () => void;
    let rejectWake!: (error: unknown) => void;
    const onWakeCloudMachine = vi
      .fn<(id: string) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            resolveWake = resolve;
            rejectWake = reject;
          })
      )
      .mockImplementationOnce(() => {
        throw new Error('machine_busy');
      });

    act(() =>
      root.render(
        withTestI18n(
          <>
            <SessionInfoBar
              {...CONTEXT_LESS_PROPS}
              status={{
                kind: 'cloud-machine-sleeping',
                machineName: 'Lody Cloud Machine',
                machineId: cloudMachineId,
              }}
              machine={baseCloudMachine}
              onWakeCloudMachine={onWakeCloudMachine}
            />
            <SessionStatusStrip
              state={{
                kind: 'cloud-machine-sleeping',
                machineName: 'Lody Cloud Machine',
                machineId: cloudMachineId,
              }}
              onWakeCloudMachine={onWakeCloudMachine}
            />
          </>,
          testI18n
        )
      )
    );

    const statusWakeBtns = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Wake"]'
    );
    expect(statusWakeBtns).toHaveLength(2);
    const barWakeBtn = statusWakeBtns[0]!;
    const stripWakeBtn = statusWakeBtns[1]!;

    // First click puts the chip Wake button into disabled/pending state and dedupes repeat clicks.
    act(() => barWakeBtn.click());
    expect(barWakeBtn.disabled).toBe(true);
    act(() => barWakeBtn.click());
    expect(onWakeCloudMachine).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectWake(new Error('machine_busy'));
    });
    expect(barWakeBtn.disabled).toBe(false);
    expect(toastSpy).toHaveBeenCalled();

    // Synchronous throw in wake handler must also be caught cleanly and re-enable standalone strip button.
    await act(async () => {
      stripWakeBtn.click();
    });
    expect(stripWakeBtn.disabled).toBe(false);
    expect(onWakeCloudMachine).toHaveBeenCalledTimes(2);
    expect(toastSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Stopping cloud machine keeps manual Wake available in Machine details popover, but absent handler or machineId hides Wake.
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar
            {...CONTEXT_LESS_PROPS}
            status={{ kind: 'cloud-machine-sleeping', machineName: 'Lody Cloud Machine' }}
            machine={{
              ...baseCloudMachine,
              cloud: { ...baseCloudMachine.cloud!, displayState: 'stopping' },
            }}
          />,
          testI18n
        )
      )
    );
    expect(container.querySelector('button[aria-label="Wake"]')).toBeNull();
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="Machine details"]')!.click()
    );
    const openCard = document.body.querySelector('[role="dialog"]')!;
    expect(
      Array.from(openCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === 'Wake'
      )
    ).toBeUndefined();
    toastSpy.mockRestore();
    void resolveWake;
  });

  it('preserves parent project, branch, diff stat, and All Changes entry on a new draft child tab', async () => {
    const platform = createLocalPlatformProvider({
      session: createStaticStore({ status: 'unauthenticated' }),
      workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
    });
    const authConvexValue: AuthenticatedConvexContextValue = {
      canQuery: false,
      isLoading: false,
      isAuthenticated: false,
      authSessionId: null,
      confirmedUnauthenticated: true,
      isRecovering: false,
      claimAutomaticCommand: () => false,
      requestAuthRecovery: () => {},
    };
    const onOpenAllChanges = vi.fn();
    const draftTab = createDraftSessionTab({
      cliType: 'builtin',
      agentType: 'codex',
      modeId: null,
      modelId: null,
    });
    const parentWithBranch: SessionMeta = {
      id: 'session-parent' as SessionId,
      machineId: 'machine-1' as MachineId,
      createdAt: '2026-08-26T00:00:00.000Z',
      title: 'Main session',
      userId: 'user-1',
      status: { type: 'idle' },
      cliType: 'builtin',
      agentType: 'codex',
      repoFullName: 'loro-dev/lody',
      project: { kind: 'github', repoFullName: 'loro-dev/lody', branch: 'main' },
      branchName: 'feat/child-tab-context',
      isWorktree: true,
    };

    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <AuthenticatedConvexContext.Provider value={authConvexValue}>
            <Provider store={createStore()}>
              <Tooltip.Provider>
                {withTestI18n(
                  <DraftSessionChatInterface
                    draft={draftTab}
                    parentSession={parentWithBranch}
                    changesDiffStat={{ add: 42, del: 12, files: 4 }}
                    onOpenAllChanges={onOpenAllChanges}
                    onDraftChange={vi.fn()}
                    onSendDraft={vi.fn().mockResolvedValue(true)}
                  />,
                  testI18n
                )}
              </Tooltip.Provider>
            </Provider>
          </AuthenticatedConvexContext.Provider>
        </PlatformContext.Provider>
      );
    });

    const infoBar = container.querySelector<HTMLElement>('[data-info-bar-surface]');
    expect(infoBar).not.toBeNull();
    expect(infoBar?.textContent).toContain('loro-dev/lody');
    expect(infoBar?.textContent).toContain('feat/child-tab-context');

    const allChangesButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="All Changes"]'
    );
    expect(allChangesButton).not.toBeNull();
    expect(allChangesButton?.textContent).toBe('+42−12');

    await act(async () => {
      allChangesButton!.click();
    });
    expect(onOpenAllChanges).toHaveBeenCalledTimes(1);
  });

  it('unifies queue and info bar into one docked tray when both exist, and sits flush when queue renders alone', () => {
    // Synthetic Loro mirror fixture omits runtime-managed schema internals.
    const queueItem = {
      $cid: 'cid-dock',
      task: 'Run follow-up checks',
      userId: 'user-1',
      userTurnId: 'turn-dock',
      timestamp: '2026-01-01T00:00:00.000Z',
      acpSessionConfig: { prompt: 'Run follow-up checks', cliType: 'codex', agentType: 'codex' },
    } as unknown as MessageQueueItem;

    const queueNode = (
      <MessageQueueDisplay
        sessionId={'session-dock' as SessionId}
        items={[queueItem]}
        onRemove={() => undefined}
        onReorder={() => undefined}
        onEditStart={() => undefined}
        onSteer={() => undefined}
      />
    );

    // Queue alone (no info bar surface or machine): standalone sheet sitting flush (no unified dock).
    act(() =>
      root.render(
        withTestI18n(<SessionInfoBar {...CONTEXT_LESS_PROPS} queue={queueNode} />, testI18n)
      )
    );
    expect(container.querySelector('[data-info-bar-dock="unified"]')).toBeNull();
    expect(container.querySelector('[data-info-bar-surface]')).toBeNull();
    expect(container.querySelector('[data-info-bar-flush]')).not.toBeNull();
    expect(container.querySelector('[data-queue-dock="standalone"]')).not.toBeNull();

    // Queue + info bar surface: single unified tray with queue docked inside.
    act(() =>
      root.render(
        withTestI18n(
          <SessionInfoBar {...CONTEXT_LESS_PROPS} projectName="LodyAI/Lody" queue={queueNode} />,
          testI18n
        )
      )
    );
    const unifiedDock = container.querySelector('[data-info-bar-dock="unified"]');
    expect(unifiedDock).not.toBeNull();
    expect(container.querySelector('[data-info-bar-flush]')).toBeNull();
    expect(unifiedDock?.querySelector('[data-queue-dock="infobar"]')).not.toBeNull();
    expect(unifiedDock?.querySelector('[data-info-bar-surface]')).not.toBeNull();
    expect(unifiedDock?.textContent).toContain('Run follow-up checks');
    expect(unifiedDock?.textContent).toContain('LodyAI/Lody');
  });
});

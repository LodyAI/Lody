// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { Provider, createStore } from 'jotai';
import { LoroRepo } from 'loro-repo';

import {
  ACP_CAPABILITY_CACHE_VERSION,
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getAcpCapabilityCacheKey,
  getAgentConfigRoomId,
  getMachineFlockDocId,
  getScheduleRegistryFlockDocId,
  getServerNow,
  getSessionRoomId,
  scheduleOwnSessionId,
  writeAgentConfigToFlock,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
  type ScheduleDocument,
  type ScheduleProposalMeta,
  type ScheduleRegistryRow,
  type ScheduleRuntimeRow,
  type SessionId,
  type SessionLiveStatusResponse,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { ScheduleRepository } from '@lody/shared/schedule-repository';
import en from '../../../locales/en.json';
import zh from '../../../locales/zh_CN.json';
import { composerHandle } from './composer-test-utils';

import { ScheduleForm, ScheduleListView } from '../src/components/schedules/schedule-view';
import { ScheduleDetailHeader } from '../src/components/schedules/schedule-detail';
import { ScheduleProposalNotice } from '../src/components/schedules/schedule-proposal-notice';
import { SchedulesWorkspace } from '../src/components/schedules/schedules-workspace';
import { WINDOW_DRAG_REGION_CLASS, WINDOWS_CAPTION_PAD_CLASS } from '../src/ui/window-drag-region';
import {
  inspectBoundSessionBeforeRun,
  resolveScheduleBoundSessionTarget,
} from '../src/components/schedules/schedule-run-check';
import { ScheduledQueueRow } from '../src/components/sessions/message-queue/scheduled-queue-row';
import { formatUpcoming, scheduleRowTimeZone } from '../src/components/schedules/schedule-format';
import {
  lodyPresenceNowMsAtom,
  lodyPresenceStatesAtom,
  lodyPresenceSyncStateAtom,
} from '../src/atoms/presence';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { pendingDesktopScheduleModalAtom, scheduleRegistryAtom } from '../src/atoms/schedules';
import { useOpenSchedule } from '../src/hooks/use-open-schedule';
import { Route as SchedulesRoute } from '../src/routes/$workspaceName/_auth/schedules.lazy';
import { currentWorkspaceSlugAtom, userAtom } from '../src/atoms';
import { setWorkspaceCloudMachinesAtom } from '../src/atoms/cloud-machines';
import { scheduleDeclarationSigner } from './helpers/encrypted-dispatch-signer';
import { currentWorkspaceIdAtom } from '../src/atoms/workspace-context';
import { agentConfigMetaCacheAtom, sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS } from '../src/lib/session-dispatch-state';
import { PlatformContext } from '@lody/platform/react';
import {
  CloudMachineScheduleAlarmError,
  useCloudMachineScheduleAlarms,
} from '../src/hooks/use-cloud-machine-schedule-alarms';
import { TEST_CLOUD_PLATFORM, TestCloudPlatformProvider } from './test-platform';

const layout = vi.hoisted(() => ({
  mobile: false,
  macElectron: false,
  windowsElectron: false,
  fullscreen: false,
}));
const workspaceHarness = vi.hoisted(() => ({
  workspaceId: 'ws-test' as WorkspaceId,
  machines: new Map<MachineId, MachineViewMeta>(),
  detailDoc: null as ScheduleDocument | null,
  toasts: [] as string[],
  navigates: [] as unknown[],
  routeParams: { workspaceName: 'ws-slug', scheduleId: undefined as string | undefined },
  pathname: '/ws-slug/schedules',
}));

vi.mock('../src/hooks/use-mobile', () => ({
  useIsMobile: () => layout.mobile,
}));
vi.mock('../src/lib/electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/electron')>();
  return {
    ...actual,
    isElectronRenderer: () => layout.macElectron || layout.windowsElectron,
    isMacOSElectronRenderer: () => layout.macElectron,
    isWindowsElectronRenderer: () => layout.windowsElectron,
    useElectronFullscreen: () => layout.fullscreen,
  };
});
vi.mock('@tanstack/react-router', () => ({
  createLazyFileRoute: () => (options: { component: () => unknown }) => ({
    ...options,
    useParams: () => ({ workspaceName: workspaceHarness.routeParams.workspaceName }),
  }),
  useParams: () => ({ scheduleId: workspaceHarness.routeParams.scheduleId }),
  useNavigate: () => (arg: unknown) => {
    workspaceHarness.navigates.push(arg);
  },
  useRouter: () => ({
    navigate: (arg: unknown) => {
      workspaceHarness.navigates.push(arg);
    },
    state: {
      location: {
        get pathname() {
          return workspaceHarness.pathname;
        },
      },
    },
  }),
}));
vi.mock('../src/hooks/use-workspace-feature', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/use-workspace-feature')>();
  return {
    ...actual,
    useWorkspaceFeature: () => true,
  };
});
vi.mock('../src/hooks/use-resolved-workspace-scope', () => ({
  useResolvedWorkspaceScope: () => ({
    enabled: true,
    workspaceId: workspaceHarness.workspaceId,
  }),
}));
vi.mock('../src/hooks/use-workspace-members', () => ({
  useWorkspaceMembers: () => ({ members: [{ userId: 'owner', name: 'Owner' }] }),
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({
    machines: workspaceHarness.machines,
    accessByMachineId: new Map(),
  }),
}));
vi.mock('../src/hooks/use-visible-local-projects', () => ({
  useVisibleLocalProjects: () => ({
    projects: new Map(),
    accessByProjectKey: new Map(),
  }),
}));
vi.mock('../src/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: vi.fn() }),
}));
vi.mock('../src/hooks/use-github-workspace', () => ({
  useGithubWorkspaceQuery: () => [],
}));
vi.mock('../src/lib/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/commands')>();
  return {
    ...actual,
    useCommand: () => undefined,
  };
});
vi.mock('../src/lib/toast', () => ({
  toast: {
    success: (message: string) => {
      workspaceHarness.toasts.push(message);
    },
    error: vi.fn(),
  },
}));
vi.mock('../src/hooks/use-schedules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/use-schedules')>();
  return {
    ...actual,
    useScheduleDocument: (scheduleId?: string) => ({
      document: scheduleId ? workspaceHarness.detailDoc : null,
      ready: true,
    }),
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse('2026-09-06T09:12:00+08:00');
const base = {
  ownerId: 'owner',
  machineId: 'machine',
  enabled: true,
  activationId: 'a',
  activeFrom: 0,
  createdAt: 0,
  updatedAt: 0,
  destination: { kind: 'new_session' },
  elevatedPermissions: false,
  agentConfigId: 'agent',
  definitionFingerprint: 'f',
} as unknown as ScheduleRegistryRow;
const manual = {
  ...base,
  scheduleId: 'm',
  title: 'Deploy checklist',
  trigger: { kind: 'manual' },
} as ScheduleRegistryRow;
const timed = {
  ...base,
  scheduleId: 't',
  title: 'Nightly review',
  trigger: { kind: 'cron', expression: '0 21 * * *', timeZone: 'UTC' },
} as ScheduleRegistryRow;
const context = () => ({
  machine: 'MacBook Pro',
  agent: 'Code reviewer',
  project: null,
  presence: 'online' as const,
  canToggle: true,
  canRun: true,
  canDelete: true,
});

describe('schedule list rows', () => {
  let container: HTMLDivElement;
  let root: Root;
  const handlers = {
    onOpen: vi.fn(),
    onNew: vi.fn(),
    onToggle: vi.fn(),
    onRun: vi.fn(),
    onDelete: vi.fn(),
    onClearEnded: vi.fn(),
    onOpenSession: vi.fn(),
  };
  beforeAll(async () => {
    if (!i18next.isInitialized)
      await i18next.use(initReactI18next).init({
        lng: 'en',
        resources: { en: { translation: en } },
        interpolation: { escapeValue: false },
      });
  });
  beforeEach(() => {
    Object.values(handlers).forEach((fn) => fn.mockReset());
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root.render(
        <ScheduleListView
          rows={[manual, timed]}
          runtimes={[]}
          ready
          now={NOW}
          contextForRow={context}
          {...handlers}
        />
      )
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
  const rowOf = (title: string) =>
    [...container.querySelectorAll('[data-schedule-row]')].find((row) =>
      row.textContent?.includes(title)
    )!;
  const buttonIn = (row: Element, label: string) =>
    row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

  it.each([false, true])(
    'keeps saved rows visible with a retry action (retrying=%s)',
    (retrying) => {
      const retry = vi.fn();
      act(() =>
        root.render(
          <ScheduleListView
            rows={[timed]}
            runtimes={[]}
            ready
            error="REGISTRY_UNAVAILABLE"
            retrying={retrying}
            onRetry={retry}
            {...handlers}
          />
        )
      );
      expect(rowOf('Nightly review')).toBeTruthy();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Showing saved tasks'
      );
      const button = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === (retrying ? 'Retrying…' : 'Retry')
      )!;
      expect(button.disabled).toBe(retrying);
      act(() => button.click());
      expect(retry).toHaveBeenCalledTimes(retrying ? 0 : 1);
    }
  );

  it('offers retry instead of claiming an unavailable registry is empty', () => {
    const retry = vi.fn();
    act(() =>
      root.render(
        <ScheduleListView
          rows={[]}
          runtimes={[]}
          ready
          error="REGISTRY_UNAVAILABLE"
          onRetry={retry}
          {...handlers}
        />
      )
    );
    expect(container.textContent).toContain('Schedules could not be loaded.');
    expect(container.textContent).not.toContain('No schedules yet');
    const button = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Retry'
    )!;
    act(() => button.click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each([
    ['America/Los_Angeles', '2:21 AM'],
    ['Asia/Singapore', '5:21 PM'],
  ])('shows the same machine clock in Once frequency and next run (%s)', (timeZone, time) => {
    const once: ScheduleRegistryRow = {
      ...timed,
      trigger: { kind: 'once', at: '2026-10-01T09:21:00.000Z' },
    };
    act(() =>
      root.render(
        <ScheduleListView
          rows={[once]}
          ready
          now={Date.parse('2026-10-01T00:00:00Z')}
          runtimes={[
            {
              scheduleId: once.scheduleId,
              machineId: once.machineId,
              activationId: once.activationId,
              observedDefinitionFingerprint: once.definitionFingerprint,
              nextScheduledAt: Date.parse('2026-10-01T09:21:00Z'),
              updatedAt: 0,
            },
          ]}
          contextForRow={() => ({ ...context(), timeZone })}
          {...handlers}
        />
      )
    );
    const row = container.querySelector('[data-schedule-row]')!;
    expect(row.textContent).toContain(timeZone);
    expect(row.textContent!.split(time)).toHaveLength(3);
  });

  it('gives a manual task a Run button and a timed one a Pause button', () => {
    const manualRow = rowOf('Deploy checklist');
    expect(buttonIn(manualRow, en['schedules.pause'])).toBeNull();
    act(() => buttonIn(manualRow, en['schedules.runNow'])!.click());
    expect(handlers.onRun).toHaveBeenCalledWith(manual);
    const timedRow = rowOf('Nightly review');
    expect(buttonIn(timedRow, en['schedules.runNow'])).toBeNull();
    act(() => buttonIn(timedRow, en['schedules.pause'])!.click());
    expect(handlers.onToggle).toHaveBeenCalledWith(timed);
  });

  const runtime = (row: ScheduleRegistryRow, extra: Partial<ScheduleRuntimeRow> = {}) => ({
    scheduleId: row.scheduleId,
    machineId: row.machineId,
    activationId: row.activationId,
    observedDefinitionFingerprint: row.definitionFingerprint,
    updatedAt: 0,
    ...extra,
  });
  const message = (scheduleId: string, title: string): ScheduleRegistryRow =>
    ({
      ...base,
      scheduleId,
      title,
      scheduledMessage: true,
      trigger: { kind: 'once', at: '2026-09-06T10:00:00.000Z' },
      destination: { kind: 'existing_session', sessionId: 'chat-1' },
    }) as ScheduleRegistryRow;
  const sent = message('sent', 'Ask for the CI summary');
  const pending = message('pending', 'Remind me to ship');
  const paused = {
    ...timed,
    scheduleId: 'p',
    title: 'Weekly report',
    enabled: false,
  } as ScheduleRegistryRow;
  const blocked = {
    ...timed,
    scheduleId: 'b',
    title: 'Release notes',
    projectKey: 'loro-dev/lody',
  } as ScheduleRegistryRow;
  const renderList = (props: Partial<Parameters<typeof ScheduleListView>[0]> = {}) =>
    act(() =>
      root.render(
        <ScheduleListView
          // Filters are initial state: a new key starts a fresh list.
          key={JSON.stringify(props.initialFilters ?? null)}
          rows={[manual, timed, paused, blocked, sent, pending]}
          runtimes={[
            runtime(timed, { nextScheduledAt: Date.parse('2026-09-06T13:00:00Z') }),
            runtime(blocked, { queueState: 'blocked', blockedCode: 'PERMISSION_UNAVAILABLE' }),
            runtime(sent, {
              messageState: 'sent',
              lastDispatch: {
                scheduledFor: 0,
                dispatchedAt: Date.parse('2026-09-06T00:00:00Z'),
                sessionId: 'chat-1',
              },
            }),
            runtime(pending, { messageState: 'pending' }),
          ]}
          ready
          now={NOW}
          contextForRow={(row) => ({
            ...context(),
            project: row.projectKey ?? null,
            chat: row.scheduledMessage ? { title: 'CI triage', sessionId: 'chat-1' } : undefined,
          })}
          {...handlers}
          {...props}
        />
      )
    );
  const titles = () =>
    [...container.querySelectorAll('[data-schedule-row]')].map(
      (row) => row.querySelector('button span:nth-child(2)')?.textContent
    );

  it('offers just one create action without search when the registry is empty', () => {
    renderList({ rows: [] });
    expect(container.textContent).toContain(en['schedules.empty']);
    expect(container.querySelector('input')).toBeNull();
    const createButtons = () =>
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === en['schedules.new']
      );
    expect(createButtons()).toHaveLength(1);
    expect(createButtons()[0]!.closest('header')).toBeNull();

    renderList({ rows: [], canCreate: false });
    expect(createButtons()).toHaveLength(0);
    renderList({ rows: [], hideHeader: true });
    expect(createButtons()).toHaveLength(0);
  });

  it('clears a zero-result search across tasks and messages from a single empty state', () => {
    renderList();
    const input = container.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'Missing Review'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(titles()).toEqual([]);
    expect(container.querySelectorAll('h2')).toHaveLength(0);
    expect(container.textContent).toContain('Missing Review');
    expect(container.textContent!.split(en['schedules.noMatches'])).toHaveLength(2);
    const clear = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === en['schedules.clearSearch']
    );
    expect(clear).toHaveLength(1);
    act(() => clear[0]!.click());
    expect(input.value).toBe('');
    expect(titles()).toHaveLength(6);
  });

  it('clears a filter with no results and restores both sections', () => {
    renderList({ currentUserId: 'owner', initialFilters: { owner: 'others' } });
    expect(titles()).toEqual([]);
    expect(container.querySelectorAll('h2')).toHaveLength(0);
    expect(container.textContent).toContain(en['schedules.filter.noMatches']);
    const clear = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === en['schedules.filter.clear']
    );
    expect(clear).toHaveLength(1);
    act(() => clear[0]!.click());
    expect(titles()).toHaveLength(6);
    expect(container.querySelectorAll('h2')).toHaveLength(2);
    expect(
      rowOf(blocked.title).querySelector(
        '[title="' + en['schedules.errors.PERMISSION_UNAVAILABLE'] + '"]'
      )
    ).toBeTruthy();
  });

  it('filters ownership across tasks and messages, composes with project, and clears filters', () => {
    const teammateTask = { ...blocked, ownerId: 'teammate' };
    const teammateMessage = { ...pending, ownerId: 'teammate' };
    const rows = [manual, teammateTask, sent, teammateMessage];
    renderList({ rows, currentUserId: 'owner', initialFilters: { owner: 'mine' } });
    expect(titles()).toEqual(expect.arrayContaining([manual.title, sent.title]));
    expect(titles()).toHaveLength(2);
    expect(rowOf(manual.title).textContent).toContain('You');

    renderList({ rows, currentUserId: 'owner', initialFilters: { owner: 'others' } });
    expect(titles()).toEqual(expect.arrayContaining([blocked.title, pending.title]));
    expect(titles()).toHaveLength(2);
    expect(rowOf(blocked.title).textContent).toContain('teammate');

    renderList({
      rows,
      currentUserId: 'owner',
      initialFilters: {
        owner: 'others',
        project: { kind: 'project', name: 'loro-dev/lody' },
      },
    });
    expect(titles()).toEqual([blocked.title]);
    const clear = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Clear filters'
    )!;
    act(() => clear.click());
    expect(titles()).toHaveLength(4);

    renderList({
      rows,
      currentUserId: 'owner',
      query: 'missing task',
      initialFilters: { owner: 'mine' },
    });
    expect(titles()).toEqual([]);
    expect(container.textContent).toContain(en['schedules.noMatches']);
  });

  it('clears only finished scheduled messages, and opens a message’s chat from its row', () => {
    renderList();
    const clear = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.startsWith('Clear finished')
    )!;
    act(() => clear.click());
    expect(handlers.onClearEnded).toHaveBeenCalledWith([sent]);
    const chat = rowOf('Remind me to ship').querySelector<HTMLButtonElement>(
      'button[title="Open chat “CI triage”"]'
    )!;
    act(() => chat.click());
    expect(handlers.onOpenSession).toHaveBeenCalledWith('chat-1');
    expect(handlers.onOpen).not.toHaveBeenCalled();
  });

  it('deletes a finished message from its row without opening it', () => {
    renderList();
    act(() => buttonIn(rowOf('Ask for the CI summary'), en['schedules.delete'])!.click());
    expect(handlers.onDelete).toHaveBeenCalledWith(sent);
    expect(buttonIn(rowOf('Remind me to ship'), en['schedules.delete'])).toBeNull();
  });

  it('shows a scheduled message’s text instead of its stored title', () => {
    renderList({
      contentForRow: (row) =>
        row.scheduleId === 'pending' ? 'Actually review the release notes' : undefined,
    });
    const row = rowOf('Actually review the release notes');
    expect(row.textContent).not.toContain('Remind me to ship');
    expect(row.querySelector('[title="Actually review the release notes"]')).not.toBeNull();
  });

  it('shows a scheduled message at the viewer’s clock, not the machine clock', () => {
    renderList({
      viewerTimeZone: 'Asia/Shanghai',
      contextForRow: (row) => ({
        ...context(),
        project: row.projectKey ?? null,
        timeZone: 'UTC',
        chat: row.scheduledMessage ? { title: 'CI triage', sessionId: 'chat-1' } : undefined,
      }),
    });
    expect(rowOf('Remind me to ship').textContent).toContain('6:00 PM');
    expect(rowOf('Nightly review').textContent).toContain('Runs ');
  });
});

describe('run history of a schedule that posts into one chat', () => {
  it('lists the chat’s turns stamped with this schedule, newest first, with their reply state', async () => {
    const { pickScheduleChatRuns } =
      await import('../src/components/schedules/use-schedule-chat-runs');
    const turn = (id: string, role: 'user' | 'assistant', extra: Record<string, unknown> = {}) =>
      ({ id, role, timestamp: `2026-09-0${id.slice(-1)}T00:00:00Z`, ...extra }) as never;
    const runs = pickScheduleChatRuns(
      [
        turn('u1', 'user', { scheduleRun: { scheduleId: 'journal', turnId: 'u1', title: 'J' } }),
        turn('a1', 'assistant', { userTurnId: 'u1', endedAt: 1 }),
        turn('u2', 'user'),
        turn('u3', 'user', { scheduleRun: { scheduleId: 'other', turnId: 'u3', title: 'O' } }),
        turn('u4', 'user', { scheduleRun: { scheduleId: 'journal', turnId: 'u4', title: 'J' } }),
        turn('a4', 'assistant', { userTurnId: 'u4' }),
      ],
      'journal'
    );
    expect(runs.map((run) => [run.turnId, run.state])).toEqual([
      ['u4', 'running'],
      ['u1', 'done'],
    ]);
  });
});

/**
 * The product language is `zh_CN`, which every `Intl` constructor rejects with a
 * RangeError. These render the real components under it, because the pure
 * formatters were already "correct" in isolation while the pages they back
 * crashed.
 */
describe('Chinese is a product language, not an Intl locale', () => {
  const row: ScheduleRegistryRow = {
    scheduleId: 'daily-review',
    title: '每天回顾',
    ownerId: 'owner',
    machineId: 'machine',
    enabled: true,
    activationId: 'activation',
    activeFrom: 0,
    createdAt: 0,
    updatedAt: 0,
    trigger: { kind: 'cron', expression: '0 9 * * MON-FRI', timeZone: 'Asia/Shanghai' },
    destination: { kind: 'new_session' },
    elevatedPermissions: false,
    agentConfigId: 'agent',
    definitionFingerprint: '0'.repeat(64),
    projectKind: 'github',
    projectKey: 'loro-dev/lody',
  };

  let container: HTMLDivElement;
  let root: Root;
  let instance: typeof i18next;
  beforeAll(async () => {
    instance = i18next.createInstance();
    await instance.use(initReactI18next).init({
      lng: 'zh_CN',
      resources: { zh_CN: { translation: zh }, en: { translation: en } },
      interpolation: { escapeValue: false },
    });
  });
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
  const render = (node: React.ReactNode) =>
    act(() => root.render(<I18nextProvider i18n={instance}>{node}</I18nextProvider>));

  it('shows a scheduled message on the viewer clock and other schedules on the machine clock', () => {
    const once = { kind: 'once' as const, at: '2026-09-07T09:00:00.000Z' };
    expect(
      scheduleRowTimeZone({ ...row, scheduledMessage: true, trigger: once }, 'UTC', 'Asia/Shanghai')
    ).toBe('Asia/Shanghai');
    expect(scheduleRowTimeZone({ ...row, trigger: once }, 'UTC')).toBe('UTC');
    expect(scheduleRowTimeZone(row, 'UTC')).toBe('Asia/Shanghai');
  });

  it('renders a persisted scheduled queue row under zh_CN', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    try {
      const at = NOW + 86_400_000;
      render(
        <ScheduledQueueRow
          item={{
            scheduleId: 's',
            content: '每天回顾',
            at,
            timeZone: 'Asia/Shanghai',
            state: 'pending',
          }}
        />
      );
    } finally {
      vi.useRealTimers();
    }
    const time = container.querySelector('[data-scheduled-row] button');
    expect(time?.textContent).toBe(formatUpcoming(NOW + 86_400_000, 'Asia/Shanghai', NOW, 'zh-CN'));
    expect(time?.textContent).toContain('明天');
    expect(container.textContent).toContain('每天回顾');
  });

  it('renders the schedule list in Chinese', () => {
    const runtimes: ScheduleRuntimeRow[] = [
      {
        scheduleId: row.scheduleId,
        machineId: row.machineId,
        activationId: row.activationId,
        observedDefinitionFingerprint: row.definitionFingerprint,
        updatedAt: 0,
        nextScheduledAt: Date.parse('2026-09-07T09:00:00+08:00'),
      },
    ];
    render(
      <ScheduleListView
        rows={[
          row,
          {
            ...row,
            scheduleId: 'weekly',
            trigger: { kind: 'cron', expression: '0 17 * * 1,3', timeZone: 'Asia/Shanghai' },
          },
        ]}
        runtimes={runtimes}
        ready
        now={NOW}
        onOpen={() => {}}
        onNew={() => {}}
        contextForRow={() => ({
          machine: 'MacBook',
          agent: '代码审查员',
          project: 'loro-dev/lody',
          presence: 'online',
          canToggle: true,
        })}
      />
    );
    expect(container.textContent).toContain('每天回顾');
    expect(container.textContent).toContain(zh['schedules.column.status']);
    expect(container.textContent).not.toContain('* * MON-FRI');
  });

  it.each(['en', 'zh_CN'])(
    'explains that protected-message changes need an owner save in %s',
    async (language) => {
      await act(async () => {
        await instance.changeLanguage(language);
      });
      const message = {
        ...row,
        scheduledMessage: true,
        trigger: { kind: 'once' as const, at: new Date(NOW + 60000).toISOString() },
      };
      try {
        const view = (enabled: boolean) => (
          <ScheduleListView
            rows={[{ ...message, enabled }]}
            runtimes={[
              {
                scheduleId: row.scheduleId,
                machineId: row.machineId,
                activationId: row.activationId,
                observedDefinitionFingerprint: row.definitionFingerprint,
                updatedAt: NOW,
                queueState: 'blocked',
                blockedCode: 'E2EE_SCHEDULE_NOT_AUTHORIZED',
                messageState: 'pending',
              },
            ]}
            ready
            now={NOW}
            onOpen={() => {}}
            onNew={() => {}}
            contextForRow={() => ({
              machine: 'Remote machine',
              agent: 'Agent',
              project: null,
              presence: 'online',
              canToggle: true,
            })}
          />
        );
        render(view(true));
        const recovery =
          language === 'en'
            ? 'Its owner must review and save it again before it can run.'
            : '需要由计划所有者检查并重新保存，才能执行。';
        expect(container.textContent).toContain(recovery);
        expect(container.textContent).not.toContain('E2EE_SCHEDULE_NOT_AUTHORIZED');
        render(view(false));
        expect(container.textContent).not.toContain(recovery);
        expect(container.textContent).toContain(instance.t('schedules.status.cancelling'));
      } finally {
        await act(async () => {
          await instance.changeLanguage('zh_CN');
        });
      }
    }
  );

  it('renders the editor and its weekday pickers in Chinese', () => {
    render(
      <ScheduleForm
        now={NOW}
        saving={false}
        onSave={() => {}}
        initial={{
          title: '每天回顾',
          prompt: '回顾昨天的提交。',
          trigger: { kind: 'cron', expression: '0 17 * * 1,3,5', timeZone: 'Asia/Shanghai' },
          misfire: 'run_once',
          overlap: 'queue_one',
        }}
      />
    );
    expect(container.textContent).toContain(zh['schedules.repeat.label']);
    expect(container.textContent).toContain(zh['schedules.nextRuns']);
    const monday = container.querySelector('[aria-pressed="true"]');
    expect(monday).not.toBeNull();
    expect(monday!.getAttribute('aria-label')).toBeTruthy();
  });

  it('shows short-interval auto-sleep hint only for intervals under 10 minutes on a Cloud Machine', () => {
    render(
      <ScheduleForm
        key="short"
        now={NOW}
        saving={false}
        targetIsCloudMachine
        onSave={() => {}}
        initial={{
          title: 'Fast poll',
          prompt: 'Check health',
          trigger: { kind: 'interval', everyMs: 5 * 60_000, anchorAt: new Date(NOW).toISOString() },
          misfire: 'run_once',
          overlap: 'queue_one',
        }}
      />
    );
    expect(container.textContent).toContain(zh['schedules.cloudMachineShortIntervalHint']);

    render(
      <ScheduleForm
        key="long"
        now={NOW}
        saving={false}
        targetIsCloudMachine
        onSave={() => {}}
        initial={{
          title: 'Long poll',
          prompt: 'Check health',
          trigger: {
            kind: 'interval',
            everyMs: 15 * 60_000,
            anchorAt: new Date(NOW).toISOString(),
          },
          misfire: 'run_once',
          overlap: 'queue_one',
        }}
      />
    );
    expect(container.textContent).not.toContain(zh['schedules.cloudMachineShortIntervalHint']);

    render(
      <ScheduleForm
        key="local"
        now={NOW}
        saving={false}
        targetIsCloudMachine={false}
        onSave={() => {}}
        initial={{
          title: 'Local fast poll',
          prompt: 'Check health',
          trigger: { kind: 'interval', everyMs: 5 * 60_000, anchorAt: new Date(NOW).toISOString() },
          misfire: 'run_once',
          overlap: 'queue_one',
        }}
      />
    );
    expect(container.textContent).not.toContain(zh['schedules.cloudMachineShortIntervalHint']);
  });
});

describe('bound-session pre-run check', () => {
  const machineId = 'machine-1' as MachineId;
  const sessionId = 'chat-bound' as SessionId;

  it('targets existing_session always, own_session only when created or active, and skips new_session', () => {
    const ownId = scheduleOwnSessionId('sched-own', 0);
    expect(
      resolveScheduleBoundSessionTarget(
        { scheduleId: 'sched-new', destination: { kind: 'new_session' } },
        { hasSession: () => true }
      )
    ).toBeUndefined();
    expect(
      resolveScheduleBoundSessionTarget(
        { scheduleId: 'sched-ex', destination: { kind: 'existing_session', sessionId } },
        { hasSession: () => false }
      )
    ).toEqual({ sessionId, kind: 'existing_session' });
    expect(
      resolveScheduleBoundSessionTarget(
        { scheduleId: 'sched-own', destination: { kind: 'own_session', epoch: 0 } },
        { hasSession: () => false, hasLiveStatus: () => false }
      )
    ).toBeUndefined();
    expect(
      resolveScheduleBoundSessionTarget(
        { scheduleId: 'sched-own', destination: { kind: 'own_session', epoch: 0 } },
        { hasSession: (id) => id === ownId }
      )
    ).toEqual({ sessionId: ownId, kind: 'own_session' });
  });

  it('classifies presence busy, fresh vs stale pointers, RPC busy/idle, check-to-dispatch race, and failures', async () => {
    const rpc =
      vi.fn<
        (
          machineId: MachineId,
          sessionId: SessionId,
          options?: { timeoutMs?: number }
        ) => Promise<SessionLiveStatusResponse | null>
      >();

    // 1. Live presence immediately reports busy without waiting for RPC.
    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: { type: 'running' },
          presenceSyncState: 'synced',
          machineOnline: true,
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'busy', source: 'presence', detail: 'running' });
    expect(rpc).not.toHaveBeenCalled();

    // 2. Fresh pending user-turn activation (< 30s) reports busy.
    const pendingMeta = {
      id: sessionId,
      machineId,
      userId: 'owner',
      createdAt: new Date(NOW - 5_000).toISOString(),
      lastMessageAt: NOW - 2_000,
      latestUserMsgId: 'turn-2',
      lastHandledUserMsgId: 'turn-1',
    } as SessionMeta;
    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: null,
          presenceSyncState: 'synced',
          machineOnline: true,
          sessionMeta: pendingMeta,
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'busy', source: 'pointer', detail: 'initializing' });

    // 3. Stale pending pointer (> 30s) defers to daemon RPC: daemon observing no active work => idle.
    rpc.mockResolvedValueOnce({
      type: 'session/live-status_response',
      machineId,
      sessionId,
      success: true,
      state: 'unknown',
      observedAtMs: NOW,
      reason: 'No active session presence or pending daemon work was observed.',
    });
    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: null,
          presenceSyncState: 'synced',
          machineOnline: true,
          sessionMeta: {
            ...pendingMeta,
            lastMessageAt: NOW - UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS - 1_000,
          },
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'idle' });

    // 4. Daemon RPC reporting waiting/running/initializing => busy.
    rpc.mockResolvedValueOnce({
      type: 'session/live-status_response',
      machineId,
      sessionId,
      success: true,
      state: 'waiting',
      observedAtMs: NOW,
    });
    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: null,
          presenceSyncState: 'synced',
          machineOnline: true,
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'busy', source: 'rpc', detail: 'waiting' });

    // 5. Check-to-dispatch race: session starts running while RPC is in flight.
    let midFlightStatus: { type: 'running' } | null = null;
    rpc.mockImplementationOnce(async () => {
      midFlightStatus = { type: 'running' };
      return {
        type: 'session/live-status_response',
        machineId,
        sessionId,
        success: true,
        state: 'unknown',
        observedAtMs: NOW,
      };
    });
    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: midFlightStatus,
          presenceSyncState: 'synced',
          machineOnline: true,
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'busy', source: 'presence', detail: 'running' });

    // 6. RPC failure, timeout, and definitively offline machine all return unknown.
    rpc.mockRejectedValueOnce(new Error('network error'));
    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: null,
          presenceSyncState: 'synced',
          machineOnline: true,
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'unknown', reason: 'rpc_failed', error: 'network error' });

    expect(
      await inspectBoundSessionBeforeRun({
        machineId,
        sessionId,
        getSnapshot: () => ({
          liveStatus: null,
          presenceSyncState: 'synced',
          machineOnline: false,
          nowMs: NOW,
        }),
        requestLiveStatus: rpc,
      })
    ).toEqual({ state: 'unknown', reason: 'machine_offline' });
  });
});

describe('SchedulesWorkspace manual Run now bound-session confirmation', () => {
  const workspaceId = 'ws-test' as WorkspaceId;
  const machineId = 'machine-1' as MachineId;
  const boundSessionId = 'chat-bound' as SessionId;
  let container: HTMLDivElement;
  let root: Root;
  let repo: LoroRepo;
  let store: ReturnType<typeof createStore>;
  let liveStatusResponder: (
    machineId: MachineId,
    sessionId: SessionId
  ) => Promise<SessionLiveStatusResponse | null>;
  let liveStatusCalls: Array<{ machineId: MachineId; sessionId: SessionId }>;
  let cloudCalls: Array<{ name: string; args: unknown }>;
  let cloudMutationOverride: ((name: string, args: unknown) => Promise<unknown>) | undefined;
  let withScheduleStoreOverride:
    | ((id: string, fn: () => Promise<unknown>) => Promise<unknown>)
    | undefined;
  let i18nInstance: ReturnType<typeof i18next.createInstance>;

  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const manualRequestsFor = async (scheduleId: string) => {
    const flock = await repo.openFlockDoc(getScheduleRegistryFlockDocId(workspaceId));
    return [...flock.flock.scan({ prefix: ['manual', scheduleId] })];
  };

  const setPresence = (opts: {
    machineOnline: boolean;
    sessionStatus?: { type: 'running' } | { type: 'requestPermission' } | null;
    syncState?: 'synced' | 'connecting' | 'idle';
  }) => {
    const now = Date.now();
    const states: Record<string, unknown> = {};
    if (opts.machineOnline) {
      states[`m:${machineId}`] = {
        kind: 'machine',
        machineId,
        instanceId: 'inst-1',
        updatedAt: now,
      };
    }
    if (opts.sessionStatus) {
      states[`s:${boundSessionId}`] = {
        kind: 'session',
        sessionId: boundSessionId,
        machineId,
        instanceId: 'inst-1',
        status: opts.sessionStatus,
        updatedAt: now,
      };
    }
    store.set(lodyPresenceNowMsAtom, now);
    store.set(lodyPresenceStatesAtom, states as never);
    store.set(lodyPresenceSyncStateAtom, opts.syncState ?? 'synced');
  };

  const seedSchedule = async (args: {
    scheduleId: string;
    title: string;
    destination: ScheduleRegistryRow['destination'];
    agent?: ScheduleDocument['definition']['agent'];
  }) => {
    const repository = new ScheduleRepository(repo, workspaceId);
    const saved = await repository.save({
      scheduleId: args.scheduleId,
      activationId: `act-${args.scheduleId}`,
      activityId: `ev-${args.scheduleId}`,
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: args.title,
        prompt: 'Run check',
        trigger: { kind: 'manual' },
        machineId,
        agent: args.agent ?? { agentConfigId: 'agent-1' },
        destination: args.destination,
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    const rows = await repository.list();
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows,
      runtimes: [],
      ready: true,
    });
    return saved;
  };

  const flushUi = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const mountWorkspace = async (scheduleId?: string) => {
    const testPlatform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQuery: () => undefined as never,
        useMutation: ((op: { name: string }) => async (args: unknown) => {
          cloudCalls.push({ name: op.name, args });
          if (cloudMutationOverride) {
            return await cloudMutationOverride(op.name, args);
          }
          return op.name.includes('delete')
            ? { deleted: true }
            : { synced: true, nextWakeAt: Date.now() + 60_000 };
        }) as never,
        useAction: ((op: { name: string }) => async (args: unknown) => {
          cloudCalls.push({ name: op.name, args });
          return { status: 'waking', powerState: 'waking' };
        }) as never,
      },
    };
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={testPlatform}>
          <I18nextProvider i18n={i18nInstance}>
            <Provider store={store}>
              <SchedulesWorkspace scheduleId={scheduleId} />
            </Provider>
          </I18nextProvider>
        </PlatformContext.Provider>
      );
    });
    // Wait for lazy ScheduleRepository dynamic import in SchedulesWorkspace.
    await flushUi();
    await flushUi();
  };

  const findDialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]');
  const clickButtonText = async (rootEl: ParentNode, label: string) => {
    const btn = [...rootEl.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === label
    );
    expect(btn, `expected button "${label}"`).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    await flushUi();
  };

  beforeEach(async () => {
    layout.mobile = false;
    workspaceHarness.workspaceId = workspaceId;
    workspaceHarness.toasts = [];
    workspaceHarness.navigates = [];
    workspaceHarness.detailDoc = null;
    workspaceHarness.routeParams = { workspaceName: 'ws-slug', scheduleId: undefined };
    workspaceHarness.pathname = '/ws-slug/schedules';
    workspaceHarness.machines = new Map([
      [
        machineId,
        {
          id: machineId,
          name: 'MacBook Pro',
          ownerUserId: 'owner',
          protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        } as MachineViewMeta,
      ],
    ]);
    liveStatusCalls = [];
    cloudCalls = [];
    cloudMutationOverride = undefined;
    withScheduleStoreOverride = undefined;
    liveStatusResponder = async () => ({
      type: 'session/live-status_response',
      machineId,
      sessionId: boundSessionId,
      success: true,
      state: 'unknown',
      observedAtMs: Date.now(),
    });
    repo = await LoroRepo.create({});
    store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(setWorkspaceCloudMachinesAtom, { workspaceId, machines: [] });
    store.set(userAtom, { id: 'owner', name: 'Owner' } as never);
    store.set(currentWorkspaceSlugAtom, 'ws-slug');
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(boundSessionId)]: {
        id: boundSessionId,
        title: 'Release Chat',
        machineId,
        userId: 'owner',
        agentConfigId: 'agent-1',
        createdAt: new Date(NOW).toISOString(),
      } as SessionMeta,
    });
    setPresence({ machineOnline: true, sessionStatus: null, syncState: 'synced' });
    const runtime = {
      workspaceId,
      workspaceSlug: 'ws-slug',
      contentMode: 'plaintext',
      repo,
      withScheduleStore: async (id: string, fn: () => Promise<unknown>) =>
        withScheduleStoreOverride ? await withScheduleStoreOverride(id, fn) : await fn(),
      requestSessionLiveStatus: async (mId: MachineId, sId: SessionId) => {
        liveStatusCalls.push({ machineId: mId, sessionId: sId });
        return await liveStatusResponder(mId, sId);
      },
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, runtime);

    i18nInstance = i18next.createInstance();
    await i18nInstance.use(initReactI18next).init({
      lng: 'en',
      resources: {
        en: { translation: en },
        zh_CN: { translation: zh },
      },
      interpolation: { escapeValue: false },
    });

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    await repo.destroy();
  });

  it('runs new_session and idle existing_session schedules directly from the list without confirmation', async () => {
    await seedSchedule({
      scheduleId: 'sched-new',
      title: 'Fresh Chat Task',
      destination: { kind: 'new_session' },
    });
    await seedSchedule({
      scheduleId: 'sched-idle',
      title: 'Bound Idle Task',
      destination: { kind: 'existing_session', sessionId: boundSessionId },
    });
    await mountWorkspace();

    const rowOf = (title: string) =>
      [...container.querySelectorAll('[data-schedule-row]')].find((el) =>
        el.textContent?.includes(title)
      )!;
    const runBtn = (title: string) =>
      rowOf(title).querySelector<HTMLButtonElement>(
        `button[aria-label="${en['schedules.runNow']}"]`
      )!;

    await act(async () => {
      runBtn('Fresh Chat Task').click();
    });
    await flushUi();
    expect(findDialog()).toBeNull();
    expect(liveStatusCalls).toHaveLength(0);
    expect(await manualRequestsFor('sched-new')).toHaveLength(1);

    await act(async () => {
      runBtn('Bound Idle Task').click();
    });
    await flushUi();
    expect(findDialog()).toBeNull();
    expect(liveStatusCalls).toEqual([{ machineId, sessionId: boundSessionId }]);
    expect(await manualRequestsFor('sched-idle')).toHaveLength(1);
  });

  it.each(['en', 'zh_CN'] as const)(
    'confirms before running a busy bound session, cancels without dispatch, and confirms once (%s)',
    async (language) => {
      await i18nInstance.changeLanguage(language);
      await seedSchedule({
        scheduleId: 'sched-busy',
        title: 'Release Sync',
        destination: { kind: 'existing_session', sessionId: boundSessionId },
      });
      setPresence({ machineOnline: true, sessionStatus: { type: 'running' } });
      await mountWorkspace();

      const runLabel = i18nInstance.t('schedules.runNow');
      const runBtn = container.querySelector<HTMLButtonElement>(
        `button[aria-label="${runLabel}"]`
      )!;
      await act(async () => {
        runBtn.click();
      });
      await flushUi();

      const dialog = findDialog();
      expect(dialog).not.toBeNull();
      expect(dialog!.textContent).toContain(
        i18nInstance.t('schedules.runNowBusyTitle', { chat: 'Release Chat' })
      );
      expect(dialog!.textContent).toContain(
        i18nInstance.t('schedules.runNowBusyHelp', { title: 'Release Sync' })
      );
      expect(await manualRequestsFor('sched-busy')).toHaveLength(0);

      // Cancel does not dispatch.
      await clickButtonText(dialog!, i18nInstance.t('schedules.cancel'));
      expect(findDialog()).toBeNull();
      expect(await manualRequestsFor('sched-busy')).toHaveLength(0);

      // Trigger again and confirm => dispatches exactly once.
      await act(async () => {
        runBtn.click();
      });
      await flushUi();
      await clickButtonText(findDialog()!, i18nInstance.t('schedules.runNowConfirm'));
      expect(findDialog()).toBeNull();
      expect(await manualRequestsFor('sched-busy')).toHaveLength(1);
      expect(workspaceHarness.toasts).toContain(
        i18nInstance.t('schedules.runStarted', { title: 'Release Sync' })
      );
    }
  );

  it('confirms when bound session live status check fails (unknown), and respects cancel vs confirm', async () => {
    await seedSchedule({
      scheduleId: 'sched-err',
      title: 'Nightly Check',
      destination: { kind: 'existing_session', sessionId: boundSessionId },
    });
    liveStatusResponder = async () => {
      throw new Error('RPC timeout');
    };
    await mountWorkspace();

    const runBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en['schedules.runNow']}"]`
    )!;
    await act(async () => {
      runBtn.click();
    });
    await flushUi();

    const dialog = findDialog();
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('Couldn’t confirm whether “Release Chat” is running');
    expect(await manualRequestsFor('sched-err')).toHaveLength(0);

    await clickButtonText(dialog!, en['schedules.cancel']);
    expect(await manualRequestsFor('sched-err')).toHaveLength(0);

    await act(async () => {
      runBtn.click();
    });
    await flushUi();
    await clickButtonText(findDialog()!, en['schedules.runNowConfirm']);
    expect(await manualRequestsFor('sched-err')).toHaveLength(1);
  });

  it('deduplicates rapid clicks and catches check-to-dispatch race when bound session turns busy mid-check', async () => {
    await seedSchedule({
      scheduleId: 'sched-race',
      title: 'Race Task',
      destination: { kind: 'existing_session', sessionId: boundSessionId },
    });
    const deferred = createDeferred<SessionLiveStatusResponse | null>();
    liveStatusResponder = () => deferred.promise;
    await mountWorkspace();

    const runBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en['schedules.runNow']}"]`
    )!;
    await act(async () => {
      runBtn.click();
      runBtn.click();
    });
    await flushUi();
    // Second click while check is in flight is deduplicated.
    expect(liveStatusCalls).toHaveLength(1);
    expect(await manualRequestsFor('sched-race')).toHaveLength(0);

    // Session flips to busy while the RPC is still pending.
    act(() => {
      setPresence({ machineOnline: true, sessionStatus: { type: 'running' } });
    });
    deferred.resolve({
      type: 'session/live-status_response',
      machineId,
      sessionId: boundSessionId,
      success: true,
      state: 'unknown',
      observedAtMs: Date.now(),
    });
    await flushUi();

    // Must not silently dispatch; opens busy confirmation instead.
    expect(await manualRequestsFor('sched-race')).toHaveLength(0);
    const dialog = findDialog();
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('“Release Chat” is currently running');
  });

  it('escalates detail-view Run now confirmation if the bound session becomes busy before confirm, and surfaces dispatch errors', async () => {
    const doc = await seedSchedule({
      scheduleId: 'sched-detail',
      title: 'Detail Task',
      destination: { kind: 'existing_session', sessionId: boundSessionId },
    });
    workspaceHarness.detailDoc = doc;
    await mountWorkspace('sched-detail');

    // Click the manual Run now button in the detail header while the chat is idle.
    const detailRunBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === en['schedules.runNow']
    )!;
    expect(detailRunBtn).toBeTruthy();
    await act(async () => {
      detailRunBtn.click();
    });
    await flushUi();

    // Standard detail confirmation opens first because the bound chat was idle.
    const idleDialog = findDialog();
    expect(idleDialog).not.toBeNull();
    expect(idleDialog!.textContent).toContain(en['schedules.runNowHelp']);

    // Bound chat starts running before the user confirms.
    act(() => {
      setPresence({ machineOnline: true, sessionStatus: { type: 'running' } });
    });
    await clickButtonText(idleDialog!, en['schedules.confirm']);

    // Escalated to busy confirmation instead of dispatching silently.
    expect(await manualRequestsFor('sched-detail')).toHaveLength(0);
    const busyDialog = findDialog();
    expect(busyDialog).not.toBeNull();
    expect(busyDialog!.textContent).toContain('“Release Chat” is currently running');

    // Dispatch error surfaces in the alert banner without locking future actions.
    withScheduleStoreOverride = async () => {
      throw new Error('Disk write failed');
    };
    await clickButtonText(busyDialog!, en['schedules.runNowConfirm']);
    expect(findDialog()).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Disk write failed');
    expect(await manualRequestsFor('sched-detail')).toHaveLength(0);
  });

  it('repairs stale persisted Pi options when re-saving under authoritative capabilities, and preserves them when capabilities are unavailable', async () => {
    const piAgent: AgentConfigMeta = {
      id: 'pi-agent' as never,
      machineId,
      name: 'Pi',
      cliType: 'builtin',
      agentType: 'pi',
    } as AgentConfigMeta;
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId(piAgent.id)]: piAgent,
    });
    const staleAgent = {
      agentConfigId: 'pi-agent',
      modelId: 'openai/o3-mini',
      configOptionValues: { thinking: 'max' },
    };

    const offlineDoc = await seedSchedule({
      scheduleId: 'sched-offline',
      title: 'Offline Pi Task',
      destination: { kind: 'new_session' },
      agent: staleAgent,
    });
    workspaceHarness.detailDoc = offlineDoc;
    await mountWorkspace('sched-offline');
    await act(async () => {
      document.body
        .querySelector<HTMLFormElement>('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushUi();
    await flushUi();
    const repository = new ScheduleRepository(repo, workspaceId);
    expect((await repository.read('sched-offline'))?.definition.agent).toEqual(staleAgent);

    workspaceHarness.machines = new Map([
      [
        machineId,
        {
          id: machineId,
          name: 'MacBook Pro',
          ownerUserId: 'owner',
          protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
          acpCapabilities: {
            [getAcpCapabilityCacheKey('pi-agent')]: {
              modes: [],
              models: [
                { modelId: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
                { modelId: 'openai/o3-mini', name: 'o3-mini' },
              ],
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'anthropic/claude-opus-4-6',
                  options: [
                    { value: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6' },
                    { value: 'openai/o3-mini', name: 'o3-mini' },
                  ],
                },
                {
                  id: 'thinking',
                  name: 'Thinking',
                  category: 'thought_level',
                  type: 'select',
                  currentValue: 'high',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 'high', name: 'High' },
                    { value: 'max', name: 'Max' },
                  ],
                },
              ],
              declaredModelControls: {
                'anthropic/claude-opus-4-6': { effortValues: ['low', 'high', 'max'] },
                'openai/o3-mini': { effortValues: ['off', 'high'] },
              },
              cliType: 'builtin',
              agentType: 'pi',
              cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
              provenance: 'runtime',
              updatedAt: getServerNow(),
            },
          },
        } as unknown as MachineViewMeta,
      ],
    ]);
    const brokenDoc = await seedSchedule({
      scheduleId: 'sched-broken',
      title: 'Broken Pi Task',
      destination: { kind: 'new_session' },
      agent: staleAgent,
    });
    workspaceHarness.detailDoc = brokenDoc;
    await mountWorkspace('sched-broken');
    await act(async () => {
      document.body
        .querySelector<HTMLFormElement>('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushUi();
    await flushUi();
    expect((await repository.read('sched-broken'))?.definition.agent).toEqual({
      agentConfigId: 'pi-agent',
      modelId: 'openai/o3-mini',
      configOptionValues: { thinking: 'high' },
    });
  });

  it('wakes cloud machine on Run now and syncs server schedule alarms on pause and delete without waking', async () => {
    workspaceHarness.machines = new Map([
      [
        machineId,
        {
          id: machineId,
          name: 'Cloud Sched Box',
          ownerUserId: 'owner',
          protocolCapabilities: {
            ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
            managedCloudSchedules: 1,
          },
        } as MachineViewMeta,
      ],
    ]);
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId,
      machines: [
        {
          id: 'cm-cloud-sched',
          workspaceId,
          lodyMachineId: machineId,
          displayName: 'Cloud Sched Box',
          shape: 'm-4',
          appliedShape: 'm-4',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const repository = new ScheduleRepository(repo, workspaceId);
    await repository.save({
      scheduleId: 'sched-cloud',
      activationId: 'act-cloud',
      activityId: 'ev-cloud',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Cloud Hourly Check',
        prompt: 'Check status',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId,
        agent: { agentConfigId: 'agent-1' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    await seedSchedule({
      scheduleId: 'sched-cloud-manual',
      title: 'Cloud Manual Task',
      destination: { kind: 'new_session' },
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });

    await mountWorkspace();

    const rowOf = (title: string) =>
      [...container.querySelectorAll('[data-schedule-row]')].find((el) =>
        el.textContent?.includes(title)
      )!;

    const pauseLabel = i18nInstance.t('schedules.pause', 'Pause');
    const pauseBtn = rowOf('Cloud Hourly Check').querySelector<HTMLButtonElement>(
      `button[aria-label="${pauseLabel}"]`
    )!;
    expect(pauseBtn).toBeTruthy();
    await act(async () => {
      pauseBtn.click();
    });
    await flushUi();
    expect(cloudCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'cloudMachines:upsertScheduleAlarm',
          args: expect.objectContaining({
            workspaceId,
            lodyMachineId: machineId,
            scheduleId: 'sched-cloud',
            enabled: false,
          }),
        }),
      ])
    );
    expect(cloudCalls.some((c) => c.name === 'cloudMachines:ensureAwake')).toBe(false);

    const runLabel = i18nInstance.t('schedules.runNow');
    const runBtn = rowOf('Cloud Manual Task').querySelector<HTMLButtonElement>(
      `button[aria-label="${runLabel}"]`
    )!;
    expect(runBtn).toBeTruthy();
    await act(async () => {
      runBtn.click();
    });
    await flushUi();
    expect(cloudCalls.some((c) => c.name === 'cloudMachines:ensureAwake')).toBe(true);

    const moreLabel = i18nInstance.t('schedules.more', 'More actions');
    const moreBtn = rowOf('Cloud Hourly Check').querySelector<HTMLButtonElement>(
      `button[aria-label="${moreLabel}"]`
    )!;
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn.click();
    });
    await flushUi();
    const deleteMenuItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes(i18nInstance.t('schedules.delete', 'Delete')));
    expect(deleteMenuItem).toBeTruthy();
    await act(async () => {
      deleteMenuItem!.click();
    });
    await flushUi();
    await clickButtonText(findDialog()!, i18nInstance.t('schedules.delete', 'Delete'));
    expect(cloudCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'cloudMachines:deleteScheduleAlarm',
          args: { workspaceId, lodyMachineId: machineId, scheduleId: 'sched-cloud' },
        }),
      ])
    );
  });

  it('allows creating and saving a schedule targeting a hosted Cloud Machine owned by the workspace service account', async () => {
    const cloudMachineId = 'cloud-svc-machine' as MachineId;
    workspaceHarness.machines = new Map([
      [
        cloudMachineId,
        {
          id: cloudMachineId,
          name: 'Hosted Cloud Box',
          ownerUserId: `svc_ws_${workspaceId}`,
          hostType: 'cloud',
          protocolCapabilities: {
            ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
            managedCloudSchedules: 1,
          },
        } as MachineViewMeta,
      ],
    ]);
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId('cloud-agent' as never)]: {
        id: 'cloud-agent',
        machineId: cloudMachineId,
        name: 'Claude Cloud',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
    });
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId,
      machines: [
        {
          id: 'cm-hosted-1',
          workspaceId,
          lodyMachineId: cloudMachineId,
          displayName: 'Hosted Cloud Box',
          shape: 'm-8',
          appliedShape: 'm-8',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: [],
      runtimes: [],
      ready: true,
    });

    await mountWorkspace('new');

    const nameInput = document.body.querySelector<HTMLInputElement>(
      `input[aria-label="${i18nInstance.t('schedules.name')}"]`
    )!;
    const promptInput = document.body.querySelector<HTMLElement>(
      `[aria-label="${i18nInstance.t('schedules.prompt')}"]`
    )!;
    expect(nameInput).toBeTruthy();
    expect(promptInput).toBeTruthy();

    const setValue = (el: HTMLInputElement, value: string) => {
      const proto = Object.getPrototypeOf(el);
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => {
      setValue(nameInput, 'Cloud Hosted Job');
      const prompt = composerHandle(promptInput);
      prompt.focus();
      prompt.edit('Run daily cloud diagnostics');
      expect(prompt.value).toBe('Run daily cloud diagnostics');
    });
    await flushUi();
    const saveBtn = document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(saveBtn.disabled, document.body.querySelector('form')?.textContent ?? '').toBe(false);
    await act(async () => {
      document.body
        .querySelector<HTMLFormElement>('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushUi();
    await flushUi();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBeUndefined();
    expect(document.body.querySelector('form')?.textContent ?? '').not.toContain('Fix the marked');

    const repository = new ScheduleRepository(repo, workspaceId);
    const savedRows = await repository.list();
    expect(savedRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Cloud Hosted Job',
          machineId: cloudMachineId,
          ownerId: 'owner',
        }),
      ])
    );
    expect(cloudCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'cloudMachines:upsertScheduleAlarm',
          args: expect.objectContaining({
            workspaceId,
            lodyMachineId: cloudMachineId,
            enabled: true,
          }),
        }),
      ])
    );
  });

  it('syncs Convex schedule alarm before updating Loro :sr, aborts on Convex failure or offline browser, and rolls back if :sr fails', async () => {
    const cloudMachineId = 'cloud-svc-sync' as MachineId;
    workspaceHarness.machines = new Map([
      [
        cloudMachineId,
        {
          id: cloudMachineId,
          name: 'Cloud Sync Box',
          ownerUserId: `svc_ws_${workspaceId}`,
          hostType: 'cloud',
          protocolCapabilities: {
            ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
            managedCloudSchedules: 1,
          },
        } as MachineViewMeta,
      ],
    ]);
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId('cloud-sync-agent' as never)]: {
        id: 'cloud-sync-agent',
        machineId: cloudMachineId,
        name: 'Claude Cloud',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
    });
    const repository = new ScheduleRepository(repo, workspaceId);
    await repository.save({
      scheduleId: 'sched-sync-order',
      activationId: 'act-sync-order',
      activityId: 'ev-sync-order',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Sync Order Task',
        prompt: 'Check ordering',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId: cloudMachineId,
        agent: { agentConfigId: 'cloud-sync-agent' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });

    const events: string[] = [];
    let failConvex = false;
    let failStore = false;
    cloudMutationOverride = async (name) => {
      events.push(`convex:${name}`);
      if (failConvex) throw new Error('convex unavailable');
      return { synced: true, nextWakeAt: NOW + 60_000 };
    };
    withScheduleStoreOverride = async (_id, fn) => {
      events.push('store:write');
      if (failStore) throw new Error('loro write failed');
      return await fn();
    };

    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      await mountWorkspace();
      const getPauseBtn = () =>
        [...container.querySelectorAll('[data-schedule-row]')]
          .find((el) => el.textContent?.includes('Sync Order Task'))!
          .querySelector<HTMLButtonElement>(
            `button[aria-label="${i18nInstance.t('schedules.pause', 'Pause')}"]`
          )!;

      await act(async () => {
        getPauseBtn().click();
      });
      await flushUi();
      expect(events).toEqual([]);
      expect((await repository.read('sched-sync-order'))?.definition.enabled).toBe(true);
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
        en['cloudMachines.schedules.offlineRequired']
      );

      onlineSpy.mockReturnValue(true);
      failConvex = true;
      await act(async () => {
        getPauseBtn().click();
      });
      await flushUi();
      expect(events).toEqual(['convex:cloudMachines:upsertScheduleAlarm']);
      expect((await repository.read('sched-sync-order'))?.definition.enabled).toBe(true);
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
        en['cloudMachines.schedules.syncFailed']
      );

      events.length = 0;
      failConvex = false;
      failStore = true;
      await act(async () => {
        getPauseBtn().click();
      });
      await flushUi();
      expect(events).toEqual([
        'convex:cloudMachines:upsertScheduleAlarm',
        'store:write',
        'convex:cloudMachines:upsertScheduleAlarm',
      ]);
      expect((await repository.read('sched-sync-order'))?.definition.enabled).toBe(true);

      events.length = 0;
      failStore = false;
      await act(async () => {
        getPauseBtn().click();
      });
      await flushUi();
      expect(events).toEqual(['convex:cloudMachines:upsertScheduleAlarm', 'store:write']);
      expect((await repository.read('sched-sync-order'))?.definition.enabled).toBe(false);
    } finally {
      onlineSpy.mockRestore();
    }
  });

  it('allows workspace switch during save while syncing Convex alarm before store write on the original workspace', async () => {
    workspaceHarness.machines = new Map([
      [
        machineId,
        {
          id: machineId,
          name: 'Cloud Race Box',
          ownerUserId: `svc_ws_${workspaceId}`,
          hostType: 'cloud',
          protocolCapabilities: {
            ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
            managedCloudSchedules: 1,
          },
        } as MachineViewMeta,
      ],
    ]);
    const repository = new ScheduleRepository(repo, workspaceId);
    await repository.save({
      scheduleId: 'sched-race',
      activationId: 'act-race',
      activityId: 'ev-race',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Race Task',
        prompt: 'Check workspace race',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId,
        agent: { agentConfigId: 'agent-1' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });

    const saveGate = createDeferred<void>();
    withScheduleStoreOverride = async (_id, fn) => {
      await saveGate.promise;
      return await fn();
    };

    await mountWorkspace();
    const row = [...container.querySelectorAll('[data-schedule-row]')].find((el) =>
      el.textContent?.includes('Race Task')
    )!;
    const pauseBtn = row.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18nInstance.t('schedules.pause', 'Pause')}"]`
    )!;
    await act(async () => {
      pauseBtn.click();
    });

    const otherWorkspace = 'ws-other' as WorkspaceId;
    await act(async () => {
      workspaceHarness.workspaceId = otherWorkspace;
      store.set(currentWorkspaceIdAtom, otherWorkspace);
      store.set(setWorkspaceCloudMachinesAtom, {
        workspaceId: otherWorkspace,
        machines: [],
      });
    });

    await act(async () => {
      saveGate.resolve();
      await flushUi();
    });
    await flushUi();

    expect(cloudCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'cloudMachines:upsertScheduleAlarm',
          args: expect.objectContaining({
            workspaceId,
            lodyMachineId: machineId,
            scheduleId: 'sched-race',
            enabled: false,
          }),
        }),
      ])
    );
    expect(
      cloudCalls.some(
        (c) =>
          c.name === 'cloudMachines:upsertScheduleAlarm' &&
          (c.args as { workspaceId?: string }).workspaceId === otherWorkspace
      )
    ).toBe(false);
  });

  it('does not call Convex or write schedule metadata in E2EE workspaces', async () => {
    const declarations = scheduleDeclarationSigner();
    const e2eeRuntime = {
      workspaceId,
      workspaceSlug: 'ws-slug',
      contentMode: 'e2ee',
      protectedCodeCollabRole: { get: () => 'write' as const, subscribe: () => () => undefined },
      repo,
      signScheduleDeclaration: declarations.signScheduleDeclaration,
      withScheduleStore: async (_id: string, fn: () => Promise<unknown>) => await fn(),
      requestSessionLiveStatus: async (mId: MachineId, sId: SessionId) =>
        await liveStatusResponder(mId, sId),
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, e2eeRuntime);

    const repository = new ScheduleRepository(repo, workspaceId, {
      protectedContent: true,
      signDeclaration: declarations.signScheduleDeclaration,
    });
    await repository.save({
      scheduleId: 'sched-e2ee',
      activationId: 'act-e2ee',
      activityId: 'ev-e2ee',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Secret E2EE Cron',
        prompt: 'Secret prompt',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId,
        agent: { agentConfigId: 'agent-1' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });

    await mountWorkspace();
    const row = [...container.querySelectorAll('[data-schedule-row]')].find((el) =>
      el.textContent?.includes('Secret E2EE Cron')
    )!;
    const pauseBtn = row.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18nInstance.t('schedules.pause', 'Pause')}"]`
    )!;
    await act(async () => {
      pauseBtn.click();
    });
    await flushUi();

    expect(
      cloudCalls.some(
        (c) =>
          c.name === 'cloudMachines:upsertScheduleAlarm' ||
          c.name === 'cloudMachines:deleteScheduleAlarm'
      )
    ).toBe(false);
  });

  it('shows the blocking reason once on settings and keeps it available in history', async () => {
    workspaceHarness.detailDoc = await seedSchedule({
      scheduleId: 'blocked',
      title: 'Release check',
      destination: { kind: 'new_session' },
    });
    const registry = store.get(scheduleRegistryAtom);
    const row = registry.rows[0]!;
    store.set(scheduleRegistryAtom, {
      ...registry,
      runtimes: [
        {
          scheduleId: row.scheduleId,
          activationId: row.activationId,
          machineId: row.machineId,
          observedDefinitionFingerprint: row.definitionFingerprint,
          updatedAt: NOW,
          queueState: 'blocked',
          blockedCode: 'PERMISSION_UNAVAILABLE',
        },
      ],
    });
    await mountWorkspace(row.scheduleId);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const reason = en['schedules.errors.PERMISSION_UNAVAILABLE'];
    expect(dialog.textContent!.split(reason)).toHaveLength(2);
    await clickButtonText(dialog, en['schedules.history']);
    expect(dialog.textContent).toContain(en['schedules.history.empty']);
    expect(dialog.textContent!.split(reason)).toHaveLength(2);
  });

  it('keeps a demoted E2EE Guest from pausing, deleting or editing its own schedule in the detail view', async () => {
    const declarations = scheduleDeclarationSigner();
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'ws-slug',
      contentMode: 'e2ee',
      protectedCodeCollabRole: { get: () => 'read' as const, subscribe: () => () => undefined },
      repo,
      signScheduleDeclaration: declarations.signScheduleDeclaration,
      withScheduleStore: async (_id: string, fn: () => Promise<unknown>) => await fn(),
      requestSessionLiveStatus: async (mId: MachineId, sId: SessionId) =>
        await liveStatusResponder(mId, sId),
    } as unknown as WorkspaceRuntime);
    const repository = new ScheduleRepository(repo, workspaceId, {
      protectedContent: true,
      signDeclaration: declarations.signScheduleDeclaration,
    });
    const saved = await repository.save({
      scheduleId: 'sched-guest',
      activationId: 'act-guest',
      activityId: 'ev-guest',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Guest Owned Cron',
        prompt: 'Secret prompt',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId,
        agent: { agentConfigId: 'agent-1' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });
    workspaceHarness.detailDoc = saved;
    await mountWorkspace('sched-guest');

    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain(en['schedules.readOnly']);
    expect(dialog.textContent).toContain(en['schedules.ownerOnly']);

    // The Guest still owns the schedule, but ownership alone must not unlock writes.
    const enabledSwitch = document.body
      .querySelector('[role="dialog"]')
      ?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(enabledSwitch).toBeTruthy();
    expect(enabledSwitch!.disabled || enabledSwitch!.getAttribute('aria-disabled') === 'true').toBe(
      true
    );
    await act(async () => {
      enabledSwitch!.click();
    });
    await flushUi();
    expect((await repository.list()).find((r) => r.scheduleId === 'sched-guest')?.enabled).toBe(
      true
    );

    const detail = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(detail).toBeTruthy();
    const more = detail!.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18nInstance.t('schedules.more', 'More actions')}"]`
    );
    expect(more).toBeTruthy();
    await act(async () => {
      more!.click();
    });
    await flushUi();
    const deleteItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.includes(en['schedules.delete'])
    );
    expect(deleteItem).toBeTruthy();
    expect(deleteItem!.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      deleteItem!.click();
    });
    await flushUi();
    expect(findDialog()).toBeNull();

    const saveButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === en['schedules.save']
    );
    expect(saveButton?.disabled ?? true).toBe(true);
  });

  it('blocks creating, running, and resuming schedules on a hosted Cloud Machine that lacks managedCloudSchedules even before catalog loads', async () => {
    const legacyCloudId = 'legacy-cloud-machine' as MachineId;
    const { managedCloudSchedules: _omitted, ...legacyProtocolCapabilities } =
      CURRENT_MACHINE_PROTOCOL_CAPABILITIES;
    workspaceHarness.machines = new Map([
      [
        legacyCloudId,
        {
          id: legacyCloudId,
          name: 'Legacy Cloud Box',
          ownerUserId: `svc_ws_${workspaceId}`,
          hostType: 'cloud',
          protocolCapabilities: legacyProtocolCapabilities,
        } as MachineViewMeta,
      ],
    ]);
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId('legacy-cloud-agent' as never)]: {
        id: 'legacy-cloud-agent',
        machineId: legacyCloudId,
        name: 'Claude Legacy Cloud',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
    });
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId,
      machines: [],
    });

    const repository = new ScheduleRepository(repo, workspaceId);
    const legacyDoc = await repository.save({
      scheduleId: 'sched-legacy-cloud',
      activationId: 'act-legacy-cloud',
      activityId: 'ev-legacy-cloud',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Legacy Cloud Task',
        prompt: 'Check legacy cloud',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId: legacyCloudId,
        agent: { agentConfigId: 'legacy-cloud-agent' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    await repository.setEnabled({
      scheduleId: 'sched-legacy-cloud',
      enabled: false,
      actorId: 'owner',
      now: NOW + 1,
      activationId: 'act-legacy-cloud-2',
      requestId: 'req-legacy-cloud-2',
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });

    workspaceHarness.detailDoc = (await repository.read('sched-legacy-cloud')) ?? legacyDoc;
    await mountWorkspace('sched-legacy-cloud');

    const row = [...container.querySelectorAll('[data-schedule-row]')].find((el) =>
      el.textContent?.includes('Legacy Cloud Task')
    )!;
    const resumeBtn = row.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18nInstance.t('schedules.resume', 'Resume')}"]`
    );
    expect(resumeBtn?.disabled ?? true).toBe(true);
    const runBtn = row.querySelector<HTMLButtonElement>(
      `button[aria-label="${i18nInstance.t('schedules.runNow')}"]`
    );
    expect(runBtn?.disabled ?? true).toBe(true);

    expect(document.body.textContent).toContain(en['cloudMachines.schedules.upgrade']);
    const saveBtn = document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(saveBtn.disabled).toBe(true);

    await act(async () => root.unmount());
    root = createRoot(container);
    await mountWorkspace('new');
    expect(document.body.querySelector('form')?.textContent ?? '').not.toContain(
      'Legacy Cloud Box'
    );
  });

  it('blocks offline Cloud->Private switch, rolls back Cloud B on :sr failure, and awaits Cloud A deletion before calling onSaved', async () => {
    const cloudAId = 'cloud-a' as MachineId;
    const cloudBId = 'cloud-b' as MachineId;
    const privateId = 'private-mac' as MachineId;
    workspaceHarness.machines = new Map([
      [
        cloudAId,
        {
          id: cloudAId,
          name: 'Cloud A',
          ownerUserId: `svc_ws_${workspaceId}`,
          hostType: 'cloud',
          protocolCapabilities: {
            ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
            managedCloudSchedules: 1,
          },
        } as MachineViewMeta,
      ],
      [
        cloudBId,
        {
          id: cloudBId,
          name: 'Cloud B',
          ownerUserId: `svc_ws_${workspaceId}`,
          hostType: 'cloud',
          protocolCapabilities: {
            ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
            managedCloudSchedules: 1,
          },
        } as MachineViewMeta,
      ],
      [
        privateId,
        {
          id: privateId,
          name: 'Private Mac',
          ownerUserId: 'owner',
          protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        } as MachineViewMeta,
      ],
    ]);
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId('agent-cloud-a' as never)]: {
        id: 'agent-cloud-a',
        machineId: cloudAId,
        name: 'Claude Cloud A',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
      [getAgentConfigRoomId('agent-cloud-b' as never)]: {
        id: 'agent-cloud-b',
        machineId: cloudBId,
        name: 'Claude Cloud B',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
      [getAgentConfigRoomId('agent-private' as never)]: {
        id: 'agent-private',
        machineId: privateId,
        name: 'Claude Private',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
    });
    store.set(setWorkspaceCloudMachinesAtom, {
      workspaceId,
      machines: [
        {
          id: 'cm-a',
          workspaceId,
          lodyMachineId: cloudAId,
          displayName: 'Cloud A',
          shape: 'm-4',
          appliedShape: 'm-4',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'cm-b',
          workspaceId,
          lodyMachineId: cloudBId,
          displayName: 'Cloud B',
          shape: 'm-4',
          appliedShape: 'm-4',
          lifecycleState: 'ready',
          powerState: 'asleep',
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    const repository = new ScheduleRepository(repo, workspaceId);
    const initialDoc = await repository.save({
      scheduleId: 'sched-switch',
      activationId: 'act-switch',
      activityId: 'ev-switch',
      actorId: 'owner',
      now: NOW,
      create: true,
      draft: {
        title: 'Switch Target Job',
        prompt: 'Check switch flow',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: new Date(NOW).toISOString() },
        machineId: cloudAId,
        agent: { agentConfigId: 'agent-cloud-a' },
        destination: { kind: 'new_session' },
        misfirePolicy: { kind: 'run_once' },
        overlapPolicy: 'queue_one',
        retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
      },
    });
    store.set(scheduleRegistryAtom, {
      workspaceId,
      rows: await repository.list(),
      runtimes: [],
      ready: true,
    });
    workspaceHarness.detailDoc = (await repository.read('sched-switch')) ?? initialDoc;
    await mountWorkspace('sched-switch');

    const selectMachine = async (label: string) => {
      const trigger = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="chat-machine-trigger"]'
      )!;
      expect(trigger).toBeTruthy();
      await act(async () => {
        trigger.click();
      });
      await flushUi();
      const menuItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.includes(label)
      );
      expect(menuItem, `expected machine option "${label}"`).toBeTruthy();
      await act(async () => {
        menuItem!.click();
      });
      await flushUi();
    };
    const submitEditor = async () => {
      await act(async () => {
        document.body
          .querySelector<HTMLFormElement>('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await flushUi();
      await flushUi();
    };

    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      await selectMachine('Private Mac');
      await submitEditor();
      expect(cloudCalls).toEqual([]);
      expect((await repository.read('sched-switch'))?.definition.machineId).toBe(cloudAId);
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
        en['cloudMachines.schedules.offlineRequired']
      );
      expect(workspaceHarness.navigates).toEqual([]);

      onlineSpy.mockReturnValue(true);
      await selectMachine('Cloud B');
      withScheduleStoreOverride = async () => {
        throw new Error('loro store down');
      };
      await submitEditor();
      expect(
        cloudCalls.map((call) => [
          call.name,
          (call.args as { lodyMachineId?: string }).lodyMachineId,
        ])
      ).toEqual([
        ['cloudMachines:upsertScheduleAlarm', cloudBId],
        ['cloudMachines:deleteScheduleAlarm', cloudBId],
      ]);
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
        'loro store down'
      );
      expect((await repository.read('sched-switch'))?.definition.machineId).toBe(cloudAId);
      expect(workspaceHarness.navigates).toEqual([]);

      cloudCalls = [];
      withScheduleStoreOverride = undefined;
      let failDelete = true;
      cloudMutationOverride = async (name) => {
        if (name === 'cloudMachines:deleteScheduleAlarm' && failDelete) {
          throw new Error('delete failed');
        }
        return name.includes('delete')
          ? { deleted: true }
          : { synced: true, nextWakeAt: NOW + 60_000 };
      };
      await submitEditor();
      expect(
        cloudCalls.map((call) => [
          call.name,
          (call.args as { lodyMachineId?: string }).lodyMachineId,
        ])
      ).toEqual([
        ['cloudMachines:upsertScheduleAlarm', cloudBId],
        ['cloudMachines:deleteScheduleAlarm', cloudAId],
      ]);
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
        en['cloudMachines.schedules.syncFailed']
      );
      expect(workspaceHarness.navigates).toEqual([]);

      cloudCalls = [];
      failDelete = false;
      await submitEditor();
      expect(
        cloudCalls.map((call) => [
          call.name,
          (call.args as { lodyMachineId?: string }).lodyMachineId,
        ])
      ).toEqual([
        ['cloudMachines:upsertScheduleAlarm', cloudBId],
        ['cloudMachines:deleteScheduleAlarm', cloudAId],
      ]);
      expect(workspaceHarness.navigates).toEqual([]);
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      onlineSpy.mockRestore();
    }
  });

  it('renders useCloudMachineScheduleAlarms without crashing when PlatformContext has cloudAccount but no ConvexProvider', async () => {
    let api: ReturnType<typeof useCloudMachineScheduleAlarms> | null = null;
    function Probe() {
      api = useCloudMachineScheduleAlarms();
      return null;
    }

    await act(async () => {
      root.render(
        <TestCloudPlatformProvider>
          <I18nextProvider i18n={i18nInstance}>
            <Provider store={store}>
              <Probe />
            </Provider>
          </I18nextProvider>
        </TestCloudPlatformProvider>
      );
    });

    expect(api).not.toBeNull();
    await expect(
      api!.syncUpsertScheduleAlarm({
        workspaceId,
        lodyMachineId: 'private-mac',
        machineOwnerUserId: 'owner',
        scheduleId: 'sched-priv',
        enabled: true,
        trigger: { kind: 'manual' },
        activeFrom: NOW,
      })
    ).resolves.toBe(false);

    let thrown: unknown;
    try {
      await api!.syncUpsertScheduleAlarm({
        workspaceId,
        lodyMachineId: 'cloud-missing-convex',
        machineOwnerUserId: `svc_ws_${workspaceId}`,
        scheduleId: 'sched-cloud-no-convex',
        enabled: true,
        trigger: { kind: 'manual' },
        activeFrom: NOW,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CloudMachineScheduleAlarmError);
    expect((thrown as Error).message).toContain(en['cloudMachines.schedules.syncFailed']);
  });

  it('keeps hook order stable when cloud mutation capability changes across renders', async () => {
    let api: ReturnType<typeof useCloudMachineScheduleAlarms> | null = null;
    function Probe() {
      api = useCloudMachineScheduleAlarms();
      return null;
    }

    const customCloudPlatform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useMutation: (() => async () => ({ synced: true })) as NonNullable<
          typeof TEST_CLOUD_PLATFORM.cloudApi
        >['useMutation'],
      },
    };

    const renderWithPlatform = async (platform: typeof TEST_CLOUD_PLATFORM | null) => {
      await act(async () => {
        root.render(
          <PlatformContext.Provider value={platform}>
            <I18nextProvider i18n={i18nInstance}>
              <Provider store={store}>
                <Probe />
              </Provider>
            </I18nextProvider>
          </PlatformContext.Provider>
        );
      });
    };

    await renderWithPlatform(customCloudPlatform);
    expect(api).not.toBeNull();
    await renderWithPlatform(null);
    expect(api).not.toBeNull();
    await renderWithPlatform(TEST_CLOUD_PLATFORM);
    expect(api).not.toBeNull();
  });

  it('opens, closes, creates, cancels and opens a chat from the desktop modal without pushing modal history entries', async () => {
    const doc = await seedSchedule({
      scheduleId: 'sched-modal-history',
      title: 'History check',
      destination: { kind: 'existing_session', sessionId: boundSessionId },
    });
    workspaceHarness.detailDoc = doc;
    await mountWorkspace();

    // Open an existing schedule row on desktop: modal opens locally without calling navigate.
    const rowButton = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-schedule-row] button'),
    ].find((el) => el.textContent?.includes('History check'));
    expect(rowButton).toBeTruthy();
    await act(async () => {
      rowButton!.click();
    });
    await flushUi();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(workspaceHarness.navigates).toEqual([]);

    // Close the modal via its Close button: modal closes without calling navigate.
    const closeBtn = document.body.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Close"]'
    );
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn!.click();
    });
    await flushUi();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(workspaceHarness.navigates).toEqual([]);

    // Open New schedule modal and cancel it: still zero navigate calls.
    await clickButtonText(container, i18nInstance.t('schedules.new', 'New schedule'));
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(workspaceHarness.navigates).toEqual([]);
    await clickButtonText(document.body.querySelector('[role="dialog"]')!, 'Cancel');
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(workspaceHarness.navigates).toEqual([]);

    // Reopen schedule, switch to Run history, and open its bound chat:
    // modal closes and pushes ONLY the session route.
    await act(async () => {
      rowButton!.click();
    });
    await flushUi();
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const historyTab = [...dialog.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
      tab.textContent?.includes(i18nInstance.t('schedules.tabs.history', 'Run history'))
    );
    expect(historyTab).toBeTruthy();
    await act(async () => {
      historyTab!.click();
    });
    await flushUi();
    const openChatBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes(i18nInstance.t('schedules.history.openChat', 'Open chat'))
    );
    expect(openChatBtn).toBeTruthy();
    await act(async () => {
      openChatBtn!.click();
    });
    await flushUi();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(workspaceHarness.navigates).toEqual([
      {
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: 'ws-slug', sessionId: boundSessionId },
      },
    ]);
  });

  it('hands off desktop /schedules/$scheduleId deep links via replace: true and keeps mobile pushed routes', async () => {
    const doc = await seedSchedule({
      scheduleId: 'sched-deep-link',
      title: 'Deep linked task',
    });
    workspaceHarness.detailDoc = doc;
    workspaceHarness.routeParams = { workspaceName: 'ws-slug', scheduleId: 'sched-deep-link' };
    const SchedulesLayoutComponent = (
      SchedulesRoute as unknown as { component: () => React.ReactNode }
    ).component;

    const testPlatform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQuery: () => undefined as never,
        useMutation: (() => async () => ({
          synced: true,
          nextWakeAt: Date.now() + 60_000,
        })) as never,
        useAction: (() => async () => ({ status: 'waking', powerState: 'waking' })) as never,
      },
    };

    // Desktop deep link opens modal and replaces URL back to /schedules.
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={testPlatform}>
          <I18nextProvider i18n={i18nInstance}>
            <Provider store={store}>
              <SchedulesLayoutComponent />
            </Provider>
          </I18nextProvider>
        </PlatformContext.Provider>
      );
    });
    await flushUi();
    await flushUi();

    expect(workspaceHarness.navigates).toEqual([
      {
        to: '/$workspaceName/schedules',
        params: { workspaceName: 'ws-slug' },
        replace: true,
      },
    ]);
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
      'Deep linked task'
    );
    expect(store.get(pendingDesktopScheduleModalAtom)).toBeNull();

    // Mobile deep link keeps the pushed full-page view without replacing to /schedules.
    await act(async () => root.unmount());
    root = createRoot(container);
    workspaceHarness.navigates = [];
    layout.mobile = true;
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={testPlatform}>
          <I18nextProvider i18n={i18nInstance}>
            <Provider store={store}>
              <SchedulesLayoutComponent />
            </Provider>
          </I18nextProvider>
        </PlatformContext.Provider>
      );
    });
    await flushUi();
    await flushUi();

    expect(workspaceHarness.navigates).toEqual([]);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain('Deep linked task');
  });

  it('useOpenSchedule avoids duplicate /schedules navigation on desktop and pushes child route on mobile', async () => {
    function OpenScheduleProbe() {
      const { openSchedule } = useOpenSchedule();
      return (
        <button type="button" data-testid="open-new-schedule" onClick={() => openSchedule('new')}>
          Open
        </button>
      );
    }

    // Already on /ws-slug/schedules on desktop: sets handoff atom, zero navigate calls.
    workspaceHarness.pathname = '/ws-slug/schedules/';
    await act(async () => {
      root.render(
        <Provider store={store}>
          <OpenScheduleProbe />
        </Provider>
      );
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="open-new-schedule"]')!.click();
    });
    expect(store.get(pendingDesktopScheduleModalAtom)).toEqual({
      workspaceName: 'ws-slug',
      scheduleId: 'new',
    });
    expect(workspaceHarness.navigates).toEqual([]);

    // On /ws-slug/chat on desktop: sets handoff atom and navigates once to /schedules.
    store.set(pendingDesktopScheduleModalAtom, null);
    workspaceHarness.pathname = '/ws-slug/chat';
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="open-new-schedule"]')!.click();
    });
    expect(store.get(pendingDesktopScheduleModalAtom)).toEqual({
      workspaceName: 'ws-slug',
      scheduleId: 'new',
    });
    expect(workspaceHarness.navigates).toEqual([
      { to: '/$workspaceName/schedules', params: { workspaceName: 'ws-slug' } },
    ]);

    // On mobile: navigates directly to /$workspaceName/schedules/$scheduleId.
    store.set(pendingDesktopScheduleModalAtom, null);
    workspaceHarness.navigates = [];
    layout.mobile = true;
    await act(async () => {
      root.render(
        <Provider store={store}>
          <OpenScheduleProbe />
        </Provider>
      );
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="open-new-schedule"]')!.click();
    });
    expect(store.get(pendingDesktopScheduleModalAtom)).toBeNull();
    expect(workspaceHarness.navigates).toEqual([
      {
        to: '/$workspaceName/schedules/$scheduleId',
        params: { workspaceName: 'ws-slug', scheduleId: 'new' },
      },
    ]);
  });

  it('loads Machine Flock agentConfig rows when ScheduleEditor mounts with an empty agent cache and enables the Machine picker', async () => {
    store.set(agentConfigMetaCacheAtom, {});
    const machineFlockHandle = await repo.openFlockDoc(
      getMachineFlockDocId(workspaceId, machineId)
    );
    const wrote = writeAgentConfigToFlock(
      machineFlockHandle.flock,
      {
        id: 'agent-flock-1',
        name: 'Claude Code',
        cliType: 'builtin',
        agentType: 'claude',
        machineId,
        env: {},
      } as AgentConfigMeta,
      NOW
    );
    expect(wrote).toBe(true);

    await mountWorkspace('new');
    // Allow the async Machine Flock read in useMachineFlockRowsByMachineIds to resolve.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushUi();

    const trigger = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-machine-trigger"]'
    );
    expect(trigger, 'expected Machine picker trigger').toBeTruthy();
    expect(trigger!.disabled).toBe(false);
    expect(trigger!.textContent).toContain('MacBook Pro');
  });
});

describe('schedule header Windows caption clearance', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(async () => {
    if (!i18next.isInitialized)
      await i18next.use(initReactI18next).init({
        lng: 'en',
        resources: { en: { translation: en } },
        interpolation: { escapeValue: false },
      });
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    layout.windowsElectron = false;
    layout.fullscreen = false;
    layout.mobile = false;
  });

  it('replaces the responsive header right padding with the Windows caption inset on ScheduleListView', () => {
    const renderHeaderClasses = (fullscreen: boolean) => {
      layout.windowsElectron = true;
      layout.fullscreen = fullscreen;
      act(() =>
        root.render(
          <I18nextProvider i18n={i18next}>
            <ScheduleListView
              rows={[timed]}
              runtimes={[]}
              ready
              onOpen={vi.fn()}
              onNew={vi.fn()}
              onToggle={vi.fn()}
              onRun={vi.fn()}
              onDelete={vi.fn()}
              onClearEnded={vi.fn()}
              onOpenSession={vi.fn()}
              contextForRow={context}
              now={NOW}
            />
          </I18nextProvider>
        )
      );
      return [...container.querySelector('header')!.classList];
    };

    const fullscreenClasses = renderHeaderClasses(true);
    const windowedClasses = renderHeaderClasses(false);
    const windowedSet = new Set(windowedClasses);

    expect(fullscreenClasses).not.toContain(WINDOWS_CAPTION_PAD_CLASS);
    expect(windowedClasses).toContain(WINDOWS_CAPTION_PAD_CLASS);
    expect(windowedClasses).toContain(WINDOW_DRAG_REGION_CLASS);
    const replacedClasses = fullscreenClasses.filter((cls) => !windowedSet.has(cls));
    expect(replacedClasses).toHaveLength(2);
  });

  it('pads ScheduleDetailHeader on narrow Windows Electron panes but leaves desktop modals untouched', () => {
    const renderDetailHeader = (mobile: boolean, fullscreen: boolean) => {
      layout.windowsElectron = true;
      layout.fullscreen = fullscreen;
      act(() =>
        root.render(
          <I18nextProvider i18n={i18next}>
            <ScheduleDetailHeader
              kind="task"
              title="Nightly review"
              actions={[]}
              onClose={vi.fn()}
              mobile={mobile}
            />
          </I18nextProvider>
        )
      );
      return [...container.firstElementChild!.classList];
    };

    const mobileFullscreenClasses = renderDetailHeader(true, true);
    const mobileWindowedClasses = renderDetailHeader(true, false);
    const mobileWindowedSet = new Set(mobileWindowedClasses);
    expect(mobileWindowedClasses).toContain(WINDOWS_CAPTION_PAD_CLASS);
    expect(mobileWindowedClasses).toContain(WINDOW_DRAG_REGION_CLASS);
    expect(mobileFullscreenClasses.filter((cls) => !mobileWindowedSet.has(cls))).toHaveLength(1);

    const desktopModalClasses = renderDetailHeader(false, false);
    expect(desktopModalClasses).not.toContain(WINDOWS_CAPTION_PAD_CLASS);
  });
});

describe('ScheduleProposalNotice Send to destination', () => {
  const workspaceId = 'ws-proposal' as WorkspaceId;
  const machineId = 'machine-proposal' as MachineId;
  const currentSessionId = 'session-current' as SessionId;
  const otherSessionId = 'session-other' as SessionId;
  const untitledSessionId = 'session-untitled' as SessionId;
  const missingSessionId = 'session-missing' as SessionId;
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;
  let i18nInstance: ReturnType<typeof i18next.createInstance>;

  beforeEach(async () => {
    workspaceHarness.workspaceId = workspaceId;
    workspaceHarness.navigates = [];
    workspaceHarness.machines = new Map([
      [
        machineId,
        {
          id: machineId,
          name: 'MacBook Pro',
          ownerUserId: 'owner',
          protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        } as MachineViewMeta,
      ],
    ]);
    store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'ws-slug');
    store.set(userAtom, { id: 'owner', name: 'Owner' } as never);
    store.set(setWorkspaceCloudMachinesAtom, { workspaceId, machines: [] });
    store.set(agentConfigMetaCacheAtom, {
      [getAgentConfigRoomId('agent-1' as never)]: {
        id: 'agent-1',
        machineId,
        name: 'Code reviewer',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
    });
    store.set(sessionMetaCacheAtom, {
      [getSessionRoomId(currentSessionId)]: {
        id: currentSessionId,
        title: 'Current workspace chat',
        machineId,
        userId: 'owner',
        agentConfigId: 'agent-1',
      } as SessionMeta,
      [getSessionRoomId(otherSessionId)]: {
        id: otherSessionId,
        title: 'Release coordination',
        machineId,
        userId: 'owner',
        agentConfigId: 'agent-1',
      } as SessionMeta,
      [getSessionRoomId(untitledSessionId)]: {
        id: untitledSessionId,
        title: '   ',
        machineId,
        userId: 'owner',
        agentConfigId: 'agent-1',
      } as SessionMeta,
    });

    i18nInstance = i18next.createInstance();
    await i18nInstance.use(initReactI18next).init({
      lng: 'en',
      resources: {
        en: { translation: en },
        zh_CN: { translation: zh },
      },
      interpolation: { escapeValue: false },
    });

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const renderNotice = async (
    meta: ScheduleProposalMeta,
    options?: { onNavigateSession?: (target: { sessionId: SessionId }) => void }
  ) => {
    const testPlatform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQuery: () => undefined as never,
        useMutation: (() => async () => ({ synced: true })) as never,
        useAction: (() => async () => ({ status: 'waking' })) as never,
      },
    };
    await act(async () => {
      root.render(
        <PlatformContext.Provider value={testPlatform}>
          <I18nextProvider i18n={i18nInstance}>
            <Provider store={store}>
              <ScheduleProposalNotice
                meta={meta}
                sessionId={currentSessionId}
                entryId="entry-1"
                itemIndex={0}
                onNavigateSession={options?.onNavigateSession}
              />
            </Provider>
          </I18nextProvider>
        </PlatformContext.Provider>
      );
    });
  };

  const sendToCell = () => {
    const terms = [...container.querySelectorAll('dt')];
    const sendToTerm = terms.find((dt) => dt.textContent === en['schedules.sendTo']);
    expect(sendToTerm).toBeTruthy();
    return sendToTerm!.nextElementSibling as HTMLElement;
  };

  const proposalMeta = (
    destination: ScheduleProposalMeta['destination']
  ): ScheduleProposalMeta => ({
    proposalId: 'prop-1',
    title: 'Daily digest',
    prompt: 'Summarise progress.',
    rule: { kind: 'daily', hour: 9, minute: 0 },
    destination,
  });

  it('shows non-clickable "Current chat" when existing_session matches the current sessionId', async () => {
    const onNavigateSession = vi.fn();
    await renderNotice(proposalMeta({ kind: 'existing_session', sessionId: currentSessionId }), {
      onNavigateSession,
    });
    const cell = sendToCell();
    expect(cell.textContent).toBe(en['schedules.destination.currentChat']);
    expect(cell.querySelector('button')).toBeNull();
    expect(onNavigateSession).not.toHaveBeenCalled();
  });

  it('shows the target session title as a link and navigates via onNavigateSession or router fallback', async () => {
    const onNavigateSession = vi.fn();
    await renderNotice(proposalMeta({ kind: 'existing_session', sessionId: otherSessionId }), {
      onNavigateSession,
    });
    let cell = sendToCell();
    let button = cell.querySelector<HTMLButtonElement>('button');
    expect(button).not.toBeNull();
    expect(button!.textContent).toContain('Release coordination');
    expect(button!.getAttribute('title')).toBe('Open chat “Release coordination”');
    await act(async () => {
      button!.click();
    });
    expect(onNavigateSession).toHaveBeenCalledWith({ sessionId: otherSessionId });
    expect(workspaceHarness.navigates).toEqual([]);

    await renderNotice(proposalMeta({ kind: 'existing_session', sessionId: otherSessionId }));
    cell = sendToCell();
    button = cell.querySelector<HTMLButtonElement>('button');
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(workspaceHarness.navigates).toEqual([
      {
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: 'ws-slug', sessionId: otherSessionId },
      },
    ]);
  });

  it('falls back to "Untitled chat" when the target session is untitled or missing', async () => {
    await renderNotice(proposalMeta({ kind: 'existing_session', sessionId: untitledSessionId }), {
      onNavigateSession: vi.fn(),
    });
    expect(sendToCell().querySelector('button')?.textContent).toContain(
      en['schedules.destination.untitledChat']
    );

    await renderNotice(proposalMeta({ kind: 'existing_session', sessionId: missingSessionId }), {
      onNavigateSession: vi.fn(),
    });
    expect(sendToCell().querySelector('button')?.textContent).toContain(
      en['schedules.destination.untitledChat']
    );
  });

  it('renders plain non-clickable text when neither onNavigateSession nor workspace slug is available', async () => {
    store.set(currentWorkspaceSlugAtom, null);
    await renderNotice(proposalMeta({ kind: 'existing_session', sessionId: otherSessionId }));
    const cell = sendToCell();
    expect(cell.textContent).toBe('Release coordination');
    expect(cell.querySelector('button')).toBeNull();
  });

  it('still shows meta.destination even when target resolution fails (target === null)', async () => {
    store.set(agentConfigMetaCacheAtom, {});
    await renderNotice(
      {
        ...proposalMeta({ kind: 'existing_session', sessionId: otherSessionId }),
        target: { agentConfigId: 'missing-agent' },
      },
      { onNavigateSession: vi.fn() }
    );
    const cell = sendToCell();
    expect(cell.querySelector('button')?.textContent).toContain('Release coordination');
    expect(container.textContent).toContain(en['schedules.proposal.agentNotFound']);

    await renderNotice(
      {
        ...proposalMeta({ kind: 'existing_session', sessionId: currentSessionId }),
        target: { agentConfigId: 'missing-agent' },
      },
      { onNavigateSession: vi.fn() }
    );
    expect(sendToCell().textContent).toBe(en['schedules.destination.currentChat']);
    expect(sendToCell().querySelector('button')).toBeNull();
  });

  it('creates a proposed schedule on a bounded canonical reader where readDirectory throws', async () => {
    const repo = await LoroRepo.create({});
    const readDirectory = vi.fn(async () => {
      throw new Error('remote_session_command_unsupported:readDirectory');
    });
    const withSessionStore = vi.fn(
      async (
        _sid: SessionId,
        fn: (s: { sessionData: { history: Record<string, unknown> } }) => Promise<unknown>
      ) =>
        fn({
          sessionData: {
            history: {
              readDirectory,
              readLatestDirectoryPage: async () => ({
                rows: [{ turnId: 'u-1', scalars: { id: 'u-1', role: 'user' } }],
                hasMoreOlder: false,
                cursor: null,
              }),
              readOlderDirectoryPage: async () => ({ rows: [], hasMoreOlder: false, cursor: null }),
              readTurn: async (turnId: string) =>
                turnId === 'u-1'
                  ? {
                      state: 'ready',
                      turn: {
                        id: 'u-1',
                        role: 'user',
                        inputConfig: {
                          prompt: 'hi',
                          modeId: 'code',
                          modelId: 'claude-sonnet-4-5',
                        },
                      },
                    }
                  : { state: 'missing' },
            },
          },
        })
    );
    const withScheduleStore = vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn());
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'ws-slug',
      contentMode: 'plaintext',
      repo,
      withSessionStore,
      withScheduleStore,
      writeSessionNoticeOutcome: vi.fn(async () => undefined),
    } as unknown as WorkspaceRuntime);

    await renderNotice({
      proposalId: 'prop-bounded-1',
      title: 'Bounded check',
      prompt: 'Check status.',
      rule: { kind: 'daily', hour: 9, minute: 30 },
      destination: { kind: 'new_session' },
      target: { machineId, agentConfigId: 'agent-1' },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const createBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === en['schedules.proposal.create']
    );
    expect(createBtn).toBeDefined();
    expect(createBtn!.disabled).toBe(false);
    await act(async () => {
      createBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(readDirectory).not.toHaveBeenCalled();
    expect(withScheduleStore).toHaveBeenCalledWith('prop-bounded-1', expect.any(Function), {
      create: true,
    });
  });
});

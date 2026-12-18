import { useGithubWorkspaceQuery } from '@/hooks/use-github-workspace';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { ScheduleMentionForm } from './schedule-mention-form';
import { resolveLinkedWorkspaceGitHubRepo } from '@/lib/session-repo';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { WorkspaceFeatureNotice } from '@/components/workspace-feature-notice';
import { ScheduledMessageEditor } from './scheduled-message-editor';
import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import { Button } from '@lody/ui/button';
import { AlertDialog } from '@/ui/dialog';
import { useIsMobile } from '@/hooks/use-mobile';
import { useMobileBackHandler } from '@/hooks/use-mobile-back-handler';
import { markMobileBackNavigation } from '@/lib/mobile-back-navigation';
import { useCommand } from '@/lib/commands';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { toast } from '@/lib/toast';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { AlertTriangle, MessageSquare, Play, Square, Trash2 } from 'lucide-react';
import {
  DEFAULT_SCHEDULE_DESTINATION,
  bindAgentRoleTarget,
  getAgentRoleEmoji,
  getDeviceTimeZone,
  getEffectiveDefaultMcpIds,
  getProjectMcpKey,
  getServerNow,
  machineSupportsSchedulesProtocol,
  scheduleOwnSessionId,
  type ScheduleRepository,
  type SessionId,
  type SessionMeta,
  type AgentConfigId,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
  type MachineViewMeta,
  type McpServerId,
  type AgentConfigMeta,
  type ProjectRef,
  type ScheduleDestination,
  type ScheduleDocument,
  type ScheduleRegistryRow,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  currentWorkspaceSlugAtom,
  sessionListAtom,
  archivedSessionListAtom,
  userAtom,
} from '@/atoms';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { mobileHomeReturnTabAtom } from '@/atoms/mobile-home-state';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import {
  onlineMachineIdsAtom,
  lodyPresenceSyncStateAtom,
  sessionLiveStatusAtomFamily,
} from '@/atoms/presence';
import { useScheduleDocument, useSchedules } from '@/hooks/use-schedules';
import { useMachineMcpDefault } from '@/hooks/use-scoped-mcp-defaults';
import { useScheduledMessageContents } from './use-scheduled-message-content';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useCloudMachineScheduleAlarms } from '@/hooks/use-cloud-machine-schedule-alarms';
import {
  buildCloudMachineDisplayInfo,
  canMachineRunScheduledMessages,
  canMachineRunSchedules,
  canUserRunScheduleOnMachine,
  isHostedCloudMachineTarget,
} from '@/lib/cloud-machines';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { DesktopMachineMenu } from '@/components/sessions/desktop-run-config-menu';
import { ProjectRefSelector } from '@/components/shared/project-ref-selector';
import { WorktreeCheckboxPill } from '@/components/shared/workdir-mode-selector';
import {
  ScheduleListView,
  matchingScheduleRuntime,
  newScheduleFormValue,
  type ScheduleFormValue,
  type ScheduleRowContext,
} from './schedule-view';
import {
  describeScheduleState,
  formatUpcoming,
  scheduleRowTimeZone,
  triggerTimeZone,
} from './schedule-format';
import {
  ScheduleDetailFrame,
  ScheduleDetailHeader,
  ScheduleDetailModal,
  ScheduleDetailPage,
  ScheduleRunList,
  type ScheduleRunEntry,
} from './schedule-detail';
import { useScheduleChatRuns } from './use-schedule-chat-runs';
import type { ScheduleAction } from './schedule-list';
import { collectScheduleSaveIssues, type ScheduleIssueField } from './schedule-save-blockers';
import { ScheduleDestinationRows, type PickableSession } from './schedule-destination-rows';
import { buildScheduleMcpMenu, getMissingScheduleMcpIds } from './schedule-mcp-menu';
import { AttachmentAddMenu } from '@/components/chat/attachment-add-menu';
import { ScheduleAgentControls } from './schedule-agent-controls';
import { FieldIssueMark } from './schedule-field-issue-mark';
import {
  buildScheduleAgentRunRefFromRole,
  pickScheduleAgent,
  reconcileScheduleAgentRunRef,
  seedScheduleAgentRunRef,
  stripScheduleAgentRole,
} from './schedule-agent-defaults';
import {
  useAgentRoleAvailability,
  useWorkspaceAgentRoles,
} from '@/hooks/use-workspace-agent-roles';
import {
  buildComposerAgentRoleItems,
  resolvePendingAgentRoleSelection,
} from '@/lib/composer-agent-roles';
import { buildAgentRoleFormValueFromRunConfig } from '@/lib/agent-role-form';
import {
  AgentRoleEditorDialog,
  openAgentRoleEditorForCreate,
  openAgentRoleEditorForEdit,
  type AgentRoleEditorState,
} from '@/components/settings/agent-role-editor-dialog';
import {
  inspectBoundSessionBeforeRun,
  resolveScheduleBoundSessionTarget,
  type BoundSessionLocalSnapshot,
  type BoundSessionRunCheckResult,
} from './schedule-run-check';
import { readChatLandingDefaults } from '@/lib/chat-landing-defaults';

const styles = stylex.create({
  loadingMessage: { padding: '20px' },
  readOnlyMessage: {
    width: '100%',
    maxWidth: '672px',
    marginLeft: 'auto',
    marginRight: 'auto',
    paddingLeft: {
      default: '16px',
      '@media (min-width: 640px)': '24px',
    },
    paddingRight: {
      default: '16px',
      '@media (min-width: 640px)': '24px',
    },
    paddingTop: '16px',
    fontSize: '0.9em',
    color: 'hsl(var(--muted-foreground))',
  },
  blockedMessage: {
    display: 'flex',
    maxWidth: '672px',
    alignItems: 'flex-start',
    columnGap: '8px',
    marginLeft: 'auto',
    marginRight: 'auto',
    marginTop: '16px',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--status-warning) / 0.4)',
    borderRadius: 'var(--radius-lg)',
    paddingLeft: {
      default: '12px',
      '@media (min-width: 640px)': '16px',
    },
    paddingRight: {
      default: '12px',
      '@media (min-width: 640px)': '16px',
    },
    paddingTop: '8px',
    paddingBottom: '8px',
    fontSize: '0.9em',
  },
  warningIcon: {
    marginTop: '2px',
    width: '14px',
    height: '14px',
    flexShrink: 0,
    color: 'hsl(var(--status-warning))',
  },
  page: {
    display: 'flex',
    height: '100%',
    minHeight: 0,
    flexDirection: 'column',
    backgroundColor: 'hsl(var(--background))',
  },
  errorNotice: {
    paddingLeft: '20px',
    paddingRight: '20px',
    paddingTop: '8px',
    paddingBottom: '8px',
    fontSize: '1em',
    color: 'hsl(var(--destructive))',
  },
  content: { minHeight: 0, flex: '1 1 0%' },
});

function SupportedSchedulesWorkspace({
  scheduleId,
  insetSafeArea = false,
  hideHeader = false,
  query,
  createScheduleRef,
}: {
  scheduleId?: string;
  /**
   * The `/schedules` route on a phone has no shell inset. The home tab
   * already clears the status bar with its own header, so it leaves this off.
   */
  insetSafeArea?: boolean;
  /** Home tab supplies the search field and the new-schedule button. */
  hideHeader?: boolean;
  /** Home search text. Omit so the list keeps its own field. */
  query?: string;
  /** Home header plus button calls this. Assigned while this list is mounted. */
  createScheduleRef?: { current: (() => void) | null };
}) {
  const { t, i18n } = useTranslation();
  const activeRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const scope = useResolvedWorkspaceScope();
  const runtime =
    scope.enabled && scope.workspaceId === activeRuntime?.workspaceId ? activeRuntime : null;
  const user = useAtomValue(userAtom);
  const { members } = useWorkspaceMembers();
  const slug = useAtomValue(currentWorkspaceSlugAtom);
  const navigate = useNavigate();
  const setReturnTab = useSetAtom(mobileHomeReturnTabAtom);
  const registry = useSchedules();
  const scheduledMessageRows = useMemo(
    () => registry.rows.filter((row) => row.scheduledMessage),
    [registry.rows]
  );
  const scheduledMessageContents = useScheduledMessageContents(scheduledMessageRows);
  const displayTitle = (item: ScheduleRegistryRow) =>
    (item.scheduledMessage ? scheduledMessageContents.get(item.scheduleId)?.trim() : undefined) ||
    item.title;
  const agents = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: true });
  const localProjects = useVisibleLocalProjects({ includeMachineFlock: true });
  const onlineMachines = useAtomValue(onlineMachineIdsAtom);
  const presenceSync = useAtomValue(lodyPresenceSyncStateAtom);
  const openSession = (id: string) => {
    if (slug)
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: slug, sessionId: id as SessionId },
      });
  };
  const mobile = useIsMobile();
  const { openSettings } = useOpenSettings();
  const store = useStore();
  const detail = useScheduleDocument(scheduleId);
  const [error, setError] = useState<{ message: string; machineId?: MachineId }>();
  const [confirmation, setConfirmation] = useState<{
    title: string;
    description: string;
    accept: () => Promise<void | 'escalated'>;
    /** Red answer for an irreversible action. */
    destructive?: boolean;
    confirmLabel?: string;
  }>();
  const [confirming, setConfirming] = useState(false);
  const confirmingRef = useRef(false);
  const inFlightRunsRef = useRef(new Set<string>());
  const [inFlightRunIds, setInFlightRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const runGenerationRef = useRef(0);
  useEffect(() => {
    runGenerationRef.current += 1;
    setConfirmation(undefined);
  }, [runtime?.workspaceId]);
  useEffect(
    () => () => {
      runGenerationRef.current += 1;
    },
    []
  );
  // ScheduleRepository builds a Mirror over the schedule doc, so the class is
  // lazy-loaded: a static import would keep `loro-crdt` (WASM) in the boot
  // chunk. The repository is null until the module resolves; every consumer
  // already guards on it.
  const [repository, setRepository] = useState<ScheduleRepository | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!runtime) {
      setRepository(null);
      return;
    }
    void import('@lody/shared/schedule-repository').then(({ ScheduleRepository }) => {
      if (cancelled) return;
      setRepository(
        new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        })
      );
    });
    return () => {
      cancelled = true;
    };
  }, [runtime]);
  // Phone list lives on the home schedules tab (workspace switch, search,
  // settings, bottom bar). Closing or saving replaces this page with that
  // tab. Desktop still returns to the schedules route.
  const open = (id?: string) => {
    if (!slug) return;
    if (!id && mobile) {
      setReturnTab('schedules');
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: slug },
        replace: true,
      });
      return;
    }
    void navigate(
      id
        ? {
            to: '/$workspaceName/schedules/$scheduleId',
            params: { workspaceName: slug, scheduleId: id },
          }
        : { to: '/$workspaceName/schedules', params: { workspaceName: slug } }
    );
  };
  useMobileBackHandler(
    () => {
      markMobileBackNavigation();
      open();
    },
    { enabled: Boolean(mobile && scheduleId), layer: 'page' }
  );
  if (createScheduleRef) createScheduleRef.current = () => open('new');
  useEffect(() => {
    if (!createScheduleRef) return undefined;
    return () => {
      createScheduleRef.current = null;
    };
  }, [createScheduleRef]);
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const { machinesById: cloudMachinesById } = useWorkspaceCloudMachines();
  const { syncUpsertScheduleAlarm, syncDeleteScheduleAlarm } = useCloudMachineScheduleAlarms();
  const mutate = async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    try {
      setError(undefined);
      return await action();
    } catch (e) {
      setError({
        message:
          e instanceof Error
            ? e.message
            : t('schedules.saveError', 'The schedule could not be saved.'),
        machineId:
          e instanceof Error && 'machineId' in e && typeof e.machineId === 'string'
            ? (e.machineId as MachineId)
            : undefined,
      });
      return undefined;
    }
  };
  const toggle = (row: ScheduleRegistryRow) => {
    const apply = async () => {
      if (!repository || !user || !runtime) return;
      const savedWorkspaceId = runtime.workspaceId;
      const isEncrypted = runtime.contentMode === 'e2ee';
      const targetMachine = machines.get(row.machineId as never);
      if (
        !row.enabled &&
        !canMachineRunSchedules({
          machine: targetMachine,
          workspaceId: savedWorkspaceId,
          cloudMachinesById,
        })
      ) {
        const cloudUpgrade =
          targetMachine &&
          isHostedCloudMachineTarget({
            machine: targetMachine,
            workspaceId: savedWorkspaceId,
            cloudMachinesById,
          }) &&
          machineSupportsSchedulesProtocol(targetMachine);
        const failure = new Error(
          cloudUpgrade
            ? t('cloudMachines.schedules.upgrade', 'Update this Cloud Machine to use schedules.')
            : t('schedules.upgrade', 'Update the target machine’s CLI to edit schedules.')
        );
        if (!cloudUpgrade) (failure as Error & { machineId?: string }).machineId = row.machineId;
        throw failure;
      }
      const nextEnabled = !row.enabled;
      const now = getServerNow();
      const nextActiveFrom = nextEnabled
        ? now
        : row.trigger.kind === 'once'
          ? Date.parse(row.trigger.at) || now
          : (row.activeFrom ?? now);
      const didSyncAlarm = !isEncrypted
        ? await syncUpsertScheduleAlarm({
            workspaceId: savedWorkspaceId,
            isEncryptedWorkspace: false,
            lodyMachineId: row.machineId,
            machineOwnerUserId: targetMachine?.ownerUserId,
            scheduleId: row.scheduleId,
            enabled: nextEnabled,
            trigger: row.trigger,
            activeFrom: nextActiveFrom,
          })
        : false;
      try {
        await runtime.withScheduleStore(row.scheduleId, () =>
          repository.setEnabled({
            scheduleId: row.scheduleId,
            enabled: nextEnabled,
            actorId: user.id,
            now,
            activationId: uuid(),
            requestId: uuid(),
          })
        );
      } catch (err) {
        if (didSyncAlarm) {
          void syncUpsertScheduleAlarm({
            workspaceId: savedWorkspaceId,
            isEncryptedWorkspace: false,
            lodyMachineId: row.machineId,
            machineOwnerUserId: targetMachine?.ownerUserId,
            scheduleId: row.scheduleId,
            enabled: row.enabled,
            trigger: row.trigger,
            activeFrom: row.activeFrom ?? now,
          }).catch(() => {});
        }
        throw err;
      }
    };
    // Resuming does not re-ask about the permission mode. The mode is chosen and
    // shown in the editor; a second dialog here only trained people to confirm
    // without reading. Ownership and machine capability are still enforced above.
    void mutate(apply);
  };
  const latestRunContextRef = useRef({
    rows: registry.rows,
    machines,
    user,
    runtime,
    repository,
    scheduledMessageContents,
  });
  latestRunContextRef.current = {
    rows: registry.rows,
    machines,
    user,
    runtime,
    repository,
    scheduledMessageContents,
  };
  const beginRunAttempt = (id: string): boolean => {
    if (inFlightRunsRef.current.has(id)) return false;
    inFlightRunsRef.current.add(id);
    setInFlightRunIds(new Set(inFlightRunsRef.current));
    return true;
  };
  const endRunAttempt = (id: string) => {
    if (!inFlightRunsRef.current.delete(id)) return;
    setInFlightRunIds(new Set(inFlightRunsRef.current));
  };
  const currentRunnableRow = (expected: ScheduleRegistryRow): ScheduleRegistryRow | null => {
    const latest = latestRunContextRef.current;
    if (!latest.user || !latest.repository || !latest.runtime) return null;
    const liveRow = latest.rows.find((entry) => entry.scheduleId === expected.scheduleId);
    if (!liveRow) return null;
    if (
      liveRow.ownerId !== latest.user.id ||
      liveRow.activationId !== expected.activationId ||
      liveRow.machineId !== expected.machineId ||
      JSON.stringify(liveRow.destination) !== JSON.stringify(expected.destination)
    ) {
      return null;
    }
    if (
      !canMachineRunSchedules({
        machine: latest.machines.get(liveRow.machineId as never),
        workspaceId: latest.runtime.workspaceId,
        cloudMachinesById,
      })
    ) {
      return null;
    }
    return liveRow;
  };
  const readBoundSessionSnapshot = (
    machineId: MachineId,
    sessionId: SessionId
  ): BoundSessionLocalSnapshot => {
    const allSessions = [...store.get(sessionListAtom), ...store.get(archivedSessionListAtom)];
    return {
      liveStatus: store.get(sessionLiveStatusAtomFamily(sessionId)),
      presenceSyncState: store.get(lodyPresenceSyncStateAtom),
      machineOnline: store.get(onlineMachineIdsAtom).has(machineId),
      sessionMeta: allSessions.find((meta) => meta.id === sessionId),
      nowMs: getServerNow(),
    };
  };
  const boundChatTitle = (item: ScheduleRegistryRow, sessionId: SessionId): string => {
    const meta = [...store.get(sessionListAtom), ...store.get(archivedSessionListAtom)].find(
      (entry) => entry.id === sessionId
    );
    return (
      meta?.title ||
      (item.destination.kind === 'own_session'
        ? t('schedules.destination.ownSession', 'One chat for this task')
        : t('schedules.destination.untitledChat', 'Untitled chat'))
    );
  };
  const requestRun = (id: string) => async () => {
    const {
      repository: currentRepository,
      user: currentUser,
      runtime: currentRuntime,
    } = latestRunContextRef.current;
    if (!currentRepository || !currentUser || !currentRuntime) return;
    await currentRuntime.withScheduleStore(id, () =>
      currentRepository.requestRun({
        scheduleId: id,
        actorId: currentUser.id,
        manualRunId: uuid(),
        now: getServerNow(),
      })
    );
  };
  const dispatchManualRun = async (
    item: ScheduleRegistryRow,
    options: { notify: boolean }
  ): Promise<void> => {
    const liveRow = currentRunnableRow(item);
    if (!liveRow) return;
    void ensureCloudMachineAwake(liveRow.machineId, { reason: 'send' });
    await requestRun(liveRow.scheduleId)();
    if (options.notify) {
      toast.success(
        t('schedules.runStarted', 'Run requested for “{{title}}”.', {
          title:
            (liveRow.scheduledMessage
              ? latestRunContextRef.current.scheduledMessageContents.get(liveRow.scheduleId)?.trim()
              : undefined) || liveRow.title,
        })
      );
    }
  };
  const checkBoundSession = async (
    item: ScheduleRegistryRow
  ): Promise<
    { kind: 'none' } | { kind: 'checked'; sessionId: SessionId; result: BoundSessionRunCheckResult }
  > => {
    const allSessions = [...store.get(sessionListAtom), ...store.get(archivedSessionListAtom)];
    const sessionIds = new Set(allSessions.map((entry) => entry.id));
    const target = resolveScheduleBoundSessionTarget(item, {
      hasSession: (id) => sessionIds.has(id),
      hasLiveStatus: (id) => store.get(sessionLiveStatusAtomFamily(id)) != null,
    });
    if (!target) return { kind: 'none' };
    const result = await inspectBoundSessionBeforeRun({
      machineId: item.machineId as MachineId,
      sessionId: target.sessionId,
      getSnapshot: () => readBoundSessionSnapshot(item.machineId as MachineId, target.sessionId),
      requestLiveStatus: latestRunContextRef.current.runtime?.requestSessionLiveStatus,
    });
    return { kind: 'checked', sessionId: target.sessionId, result };
  };
  const buildBoundSessionRunConfirmation = (
    item: ScheduleRegistryRow,
    sessionId: SessionId,
    check: Exclude<BoundSessionRunCheckResult, { state: 'idle' }>,
    source: 'list' | 'detail'
  ) => {
    const chatTitle = boundChatTitle(item, sessionId);
    const title = displayTitle(item);
    if (check.state === 'busy') {
      return {
        title: t('schedules.runNowBusyTitle', '“{{chat}}” is currently running', {
          chat: chatTitle,
        }),
        description:
          source === 'detail'
            ? t(
                'schedules.runNowBusyDetailHelp',
                'Running “{{title}}” now uses the last saved schedule (unsaved edits are excluded) and will send a new turn to this chat using its current queue or steer behavior. Run anyway?',
                { title }
              )
            : t(
                'schedules.runNowBusyHelp',
                'Running “{{title}}” now will send a new turn to this chat using its current queue or steer behavior. Run anyway?',
                { title }
              ),
        confirmLabel: t('schedules.runNowConfirm', 'Run anyway'),
        accept: async () => {
          await dispatchManualRun(item, { notify: source === 'list' });
        },
      };
    }
    return {
      title: t(
        'schedules.runNowStatusUnknownTitle',
        'Couldn’t confirm whether “{{chat}}” is running',
        { chat: chatTitle }
      ),
      description:
        source === 'detail'
          ? t(
              'schedules.runNowStatusUnknownDetailHelp',
              'Live status for this chat is unavailable right now. Running “{{title}}” uses the last saved schedule (unsaved edits are excluded) and may queue or run alongside active work in this chat. Run anyway?',
              { title }
            )
          : t(
              'schedules.runNowStatusUnknownHelp',
              'Live status for this chat is unavailable right now. Running “{{title}}” now may queue or run alongside active work in this chat. Run anyway?',
              { title }
            ),
      confirmLabel: t('schedules.runNowConfirm', 'Run anyway'),
      accept: async () => {
        await dispatchManualRun(item, { notify: source === 'list' });
      },
    };
  };
  const startManualRun = (item: ScheduleRegistryRow, source: 'list' | 'detail') => {
    if (!currentRunnableRow(item)) return;
    if (!beginRunAttempt(item.scheduleId)) return;
    const generation = runGenerationRef.current;
    void (async () => {
      try {
        const checked = await checkBoundSession(item);
        if (runGenerationRef.current !== generation) return;
        const liveRow = currentRunnableRow(item);
        if (!liveRow) return;
        if (checked.kind === 'checked' && checked.result.state !== 'idle') {
          setConfirmation(
            buildBoundSessionRunConfirmation(liveRow, checked.sessionId, checked.result, source)
          );
          return;
        }
        if (source === 'detail') {
          setConfirmation({
            title: t('schedules.runNow', 'Run now'),
            description: t(
              'schedules.runNowHelp',
              'Run with the last saved prompt, Agent, Project and permission mode. Unsaved edits are excluded. This may run alongside existing work.'
            ),
            accept: async () => {
              if (runGenerationRef.current !== generation) return;
              const latest = currentRunnableRow(liveRow);
              if (!latest) return;
              if (checked.kind === 'checked') {
                const recheck = await checkBoundSession(latest);
                if (runGenerationRef.current !== generation) return;
                if (recheck.kind === 'checked' && recheck.result.state !== 'idle') {
                  setConfirmation(
                    buildBoundSessionRunConfirmation(
                      latest,
                      recheck.sessionId,
                      recheck.result,
                      'detail'
                    )
                  );
                  return 'escalated';
                }
              }
              await dispatchManualRun(latest, { notify: false });
            },
          });
          return;
        }
        await mutate(() => dispatchManualRun(liveRow, { notify: true }));
      } finally {
        endRunAttempt(item.scheduleId);
      }
    })();
  };
  const deleteSchedule = (id: string) => async () => {
    if (!repository || !user || !runtime) return;
    const savedWorkspaceId = runtime.workspaceId;
    const isEncrypted = runtime.contentMode === 'e2ee';
    const targetRow = registry.rows.find((entry) => entry.scheduleId === id);
    const fallbackDef =
      detail.document?.definition.scheduleId === id ? detail.document.definition : undefined;
    const rowMachineId = targetRow?.machineId ?? fallbackDef?.machineId;
    const targetMachine = rowMachineId ? machines.get(rowMachineId as never) : undefined;
    const didDeleteAlarm =
      rowMachineId && !isEncrypted
        ? await syncDeleteScheduleAlarm({
            workspaceId: savedWorkspaceId,
            isEncryptedWorkspace: false,
            lodyMachineId: rowMachineId,
            machineOwnerUserId: targetMachine?.ownerUserId,
            scheduleId: id,
          })
        : false;
    try {
      await runtime.withScheduleStore(id, () => repository.delete(id, user.id, getServerNow()));
    } catch (err) {
      if (didDeleteAlarm && rowMachineId) {
        const previous = targetRow ?? fallbackDef;
        if (previous) {
          void syncUpsertScheduleAlarm({
            workspaceId: savedWorkspaceId,
            isEncryptedWorkspace: false,
            lodyMachineId: rowMachineId,
            machineOwnerUserId: targetMachine?.ownerUserId,
            scheduleId: id,
            enabled: previous.enabled,
            trigger: previous.trigger,
            activeFrom: previous.activeFrom ?? getServerNow(),
          }).catch(() => {});
        }
      }
      throw err;
    }
    if (scheduleId === id) open();
  };
  const cancelMessage = (row: ScheduleRegistryRow) => async () => {
    if (!repository || !user || !runtime) return;
    const savedWorkspaceId = runtime.workspaceId;
    const isEncrypted = runtime.contentMode === 'e2ee';
    const targetMachine = machines.get(row.machineId as never);
    const now = getServerNow();
    const activeFrom =
      row.trigger.kind === 'once' ? Date.parse(row.trigger.at) || now : (row.activeFrom ?? now);
    const didSyncAlarm = !isEncrypted
      ? await syncUpsertScheduleAlarm({
          workspaceId: savedWorkspaceId,
          isEncryptedWorkspace: false,
          lodyMachineId: row.machineId,
          machineOwnerUserId: targetMachine?.ownerUserId,
          scheduleId: row.scheduleId,
          enabled: false,
          trigger: row.trigger,
          activeFrom,
        })
      : false;
    try {
      await runtime.withScheduleStore(row.scheduleId, () =>
        repository.setEnabled({
          scheduleId: row.scheduleId,
          actorId: user.id,
          enabled: false,
          now,
          activationId: uuid(),
          requestId: uuid(),
        })
      );
    } catch (err) {
      if (didSyncAlarm) {
        void syncUpsertScheduleAlarm({
          workspaceId: savedWorkspaceId,
          isEncryptedWorkspace: false,
          lodyMachineId: row.machineId,
          machineOwnerUserId: targetMachine?.ownerUserId,
          scheduleId: row.scheduleId,
          enabled: row.enabled,
          trigger: row.trigger,
          activeFrom,
        }).catch(() => {});
      }
      throw err;
    }
  };
  // From the list, idle or new-chat schedules start at once with a toast;
  // bound chats that are running (or whose live status is unknown) confirm first.
  const runFromList = (item: ScheduleRegistryRow) => startManualRun(item, 'list');
  const confirmDelete = (item: ScheduleRegistryRow) =>
    setConfirmation({
      title: t('schedules.deleteTitle', 'Delete “{{title}}”?', { title: displayTitle(item) }),
      description: item.scheduledMessage
        ? t(
            'schedules.deleteMessageHelp',
            'The message is removed from this list. Anything already sent stays in the chat.'
          )
        : t(
            'schedules.deleteHelp',
            'Future runs stop and the schedule is removed. Chats it already started are kept.'
          ),
      accept: deleteSchedule(item.scheduleId),
      destructive: true,
      confirmLabel: t('schedules.delete', 'Delete'),
    });
  const confirmClearEnded = (items: ScheduleRegistryRow[]) =>
    setConfirmation({
      title: t('schedules.clearEndedTitle', 'Clear {{count}} finished scheduled messages?', {
        count: items.length,
      }),
      description: t(
        'schedules.clearEndedHelp',
        'They are removed from this list. Anything already sent stays in its chat.'
      ),
      // Each deletion stands alone: one failure keeps what was deleted and
      // does not stop the rest. The first original error is reported.
      accept: async () => {
        const results = await Promise.allSettled(
          items.map((item) => deleteSchedule(item.scheduleId)())
        );
        const failures = results.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        if (failures.length)
          throw new Error(
            t('schedules.clearEndedFailed', '{{count}} could not be cleared: {{error}}', {
              count: failures.length,
              error:
                failures[0]!.reason instanceof Error
                  ? failures[0]!.reason.message
                  : String(failures[0]!.reason),
            })
          );
      },
      destructive: true,
      confirmLabel: t('schedules.clear', 'Clear'),
    });
  const sessions = useAtomValue(sessionListAtom);
  const archivedSessions = useAtomValue(archivedSessionListAtom);
  // Every row looks up its chat; index once rather than scanning per row.
  const sessionsById = useMemo(
    () => new Map([...sessions, ...archivedSessions].map((meta) => [meta.id as string, meta])),
    [sessions, archivedSessions]
  );
  const { roles: workspaceAgentRoles } = useWorkspaceAgentRoles();
  const rolesById = useMemo(
    () => new Map(workspaceAgentRoles.map((role) => [role.id as string, role])),
    [workspaceAgentRoles]
  );
  const roleLabelForRow = (item: ScheduleRegistryRow): string | undefined => {
    const liveRole = item.agentRoleId ? rolesById.get(item.agentRoleId) : undefined;
    if (liveRole) return `${getAgentRoleEmoji(liveRole)} ${liveRole.name}`.trim();
    if (item.agentRoleSnapshot)
      return `${getAgentRoleEmoji(item.agentRoleSnapshot)} ${item.agentRoleSnapshot.name}`.trim();
    return undefined;
  };
  const chatFor = (item: ScheduleRegistryRow): ScheduleRowContext['chat'] => {
    const id =
      item.destination.kind === 'existing_session'
        ? item.destination.sessionId
        : item.destination.kind === 'own_session'
          ? scheduleOwnSessionId(item.scheduleId, item.destination.epoch)
          : undefined;
    if (!id) return undefined;
    const meta = sessionsById.get(id);
    return {
      title:
        meta?.title ||
        (item.destination.kind === 'own_session'
          ? t('schedules.destination.ownSession', 'One chat for this task')
          : t('schedules.destination.untitledChat', 'Untitled chat')),
      // Its own chat exists once a first run created it.
      sessionId: meta || item.destination.kind === 'existing_session' ? id : undefined,
    };
  };
  const contextForRow = (item: ScheduleRegistryRow): ScheduleRowContext => ({
    owner: members.find((member) => member.userId === item.ownerId)?.name ?? item.ownerId,
    machine: machines.get(item.machineId as never)?.name ?? item.machineId,
    timeZone: machines.get(item.machineId as never)?.timeZone,
    role: roleLabelForRow(item),
    agent: agents.find((a) => a.id === item.agentConfigId)?.name ?? item.agentConfigId,
    project: !item.projectKey
      ? null
      : item.projectKind === 'local'
        ? ([...localProjects.projects.values()].find(
            (entry) => entry.machineId === item.machineId && entry.project.id === item.projectKey
          )?.project.name ?? item.projectKey)
        : item.projectKey,
    presence: onlineMachines.has(item.machineId as never)
      ? 'online'
      : presenceSync === 'synced'
        ? 'offline'
        : 'unknown',
    canRun:
      item.ownerId === user?.id &&
      canMachineRunSchedules({
        machine: machines.get(item.machineId as never),
        workspaceId: runtime?.workspaceId,
        cloudMachinesById,
      }),
    canDelete: item.ownerId === user?.id,
    canToggle:
      item.ownerId === user?.id &&
      (item.enabled ||
        canMachineRunSchedules({
          machine: machines.get(item.machineId as never),
          workspaceId: runtime?.workspaceId,
          cloudMachinesById,
        })),
    chat: chatFor(item),
  });
  const row = registry.rows.find((r) => r.scheduleId === scheduleId);
  const isOwner = !!row && row.ownerId === user?.id;
  const rowMachine = row ? machines.get(row.machineId as never) : undefined;
  const canManage =
    isOwner &&
    canMachineRunSchedules({
      machine: rowMachine,
      workspaceId: runtime?.workspaceId,
      cloudMachinesById,
    });
  const [tab, setTab] = useState<'settings' | 'history'>('settings');
  useEffect(() => setTab('settings'), [scheduleId]);
  useCommand({
    id: 'schedules.pause',
    title: t('commands.schedules.pause', 'Pause Schedule'),
    category: 'Workspace',
    keybindings: [],
    when: () => isOwner && row?.enabled === true && !row.scheduledMessage,
    run: () => {
      if (row) toggle(row);
    },
  });
  const rowRuntime = row ? matchingScheduleRuntime(row, registry.runtimes) : undefined;
  const rowContext = row ? contextForRow(row) : undefined;
  const status =
    row && rowContext
      ? describeScheduleState(t, row, rowRuntime, {
          timeZone: scheduleRowTimeZone(row, rowContext.timeZone),
          now: getServerNow(),
          locale: i18n.language,
        })
      : undefined;
  const confirmRun = (item: ScheduleRegistryRow) => startManualRun(item, 'detail');
  const detailActions: ScheduleAction[] = [];
  if (row && rowContext) {
    if (!row.scheduledMessage && row.trigger.kind !== 'manual')
      detailActions.push({
        key: 'run',
        label: t('schedules.runNow', 'Run now'),
        icon: Play,
        disabled: !canManage || inFlightRunIds.has(row.scheduleId),
        onClick: () => confirmRun(row),
      });
    const chatId = rowContext.chat?.sessionId;
    if (chatId)
      detailActions.push({
        key: 'chat',
        label: t('schedules.openChat', 'Open chat “{{title}}”', { title: rowContext.chat!.title }),
        icon: MessageSquare,
        onClick: () => openSession(chatId),
      });
    if (row.scheduledMessage && status && status.group !== 'ended' && row.enabled)
      detailActions.push({
        key: 'cancel',
        label: t('scheduledMessage.cancel', 'Cancel scheduled message'),
        icon: Square,
        disabled: !isOwner,
        onClick: () => void mutate(cancelMessage(row)),
      });
    detailActions.push({
      key: 'delete',
      label: t('schedules.delete', 'Delete'),
      icon: Trash2,
      destructive: true,
      disabled: !isOwner,
      onClick: () => confirmDelete(row),
    });
  }
  const header = (
    <ScheduleDetailHeader
      kind={row?.scheduledMessage ? 'message' : 'task'}
      title={
        row ? displayTitle(row) : scheduleId === 'new' ? t('schedules.new', 'New schedule') : ''
      }
      status={status}
      enabled={
        !row || row.scheduledMessage || row.trigger.kind === 'manual'
          ? undefined
          : {
              value: row.enabled,
              disabled: !(row.enabled ? isOwner : canManage),
              onChange: () => toggle(row),
            }
      }
      run={
        row && !row.scheduledMessage && row.trigger.kind === 'manual'
          ? {
              disabled: !canManage || inFlightRunIds.has(row.scheduleId),
              onRun: () => confirmRun(row),
            }
          : undefined
      }
      actions={detailActions}
      onClose={() => open()}
      mobile={mobile}
    />
  );
  const showTabs = !!row && !row.scheduledMessage;
  // Saving and closing return to the full list.
  const settings = !scheduleId ? null : scheduleId === 'new' ? (
    <ScheduleEditor
      key={`${runtime?.workspaceId}:new`}
      onSaved={() => open()}
      onCancel={() => open()}
      onOpenSession={openSession}
    />
  ) : !detail.ready ? (
    <p {...stylex.props(styles.loadingMessage)}>{t('schedules.loading', 'Loading schedules…')}</p>
  ) : !detail.document || !row ? (
    <p {...stylex.props(styles.loadingMessage)}>
      {t('schedules.notFound', 'This schedule is unavailable or deleted.')}
    </p>
  ) : (
    <>
      {!canManage ? (
        <p {...stylex.props(styles.readOnlyMessage)}>
          {t(
            'schedules.readOnly',
            'Only the owner can edit this schedule, using a machine with Schedule support.'
          )}
        </p>
      ) : null}
      {rowRuntime?.blockedCode ? (
        <p {...stylex.props(styles.blockedMessage)}>
          <AlertTriangle {...stylex.props(styles.warningIcon)} />
          <span>
            {t(
              `schedules.errors.${rowRuntime.blockedCode}`,
              'Check the target machine, Agent and Project, then save the schedule again.'
            )}
          </span>
        </p>
      ) : null}
      {detail.document.message ? (
        <ScheduledMessageEditor
          key={`${runtime?.workspaceId}:${scheduleId}:${row.activationId}`}
          document={detail.document}
          disabledReason={
            !isOwner
              ? t('schedules.ownerOnly')
              : !canMachineRunScheduledMessages({
                    machine: rowMachine,
                    workspaceId: runtime?.workspaceId,
                    cloudMachinesById,
                  })
                ? rowMachine &&
                  isHostedCloudMachineTarget({
                    machine: rowMachine,
                    workspaceId: runtime?.workspaceId,
                    cloudMachinesById,
                  })
                  ? t(
                      'cloudMachines.schedules.upgrade',
                      'Update this Cloud Machine to use schedules.'
                    )
                  : t('scheduledMessage.upgrade')
                : undefined
          }
          sent={!!rowRuntime?.lastDispatch}
          state={rowRuntime?.messageState}
          onCancel={cancelMessage(row)}
          onSaved={() => open()}
        />
      ) : (
        <ScheduleEditor
          key={`${runtime?.workspaceId}:${scheduleId}:${row.activationId}`}
          document={detail.document}
          disabledReason={
            !isOwner
              ? t('schedules.ownerOnly', 'Only the schedule owner can save changes.')
              : !canManage
                ? rowMachine &&
                  isHostedCloudMachineTarget({
                    machine: rowMachine,
                    workspaceId: runtime?.workspaceId,
                    cloudMachinesById,
                  }) &&
                  machineSupportsSchedulesProtocol(rowMachine)
                  ? t(
                      'cloudMachines.schedules.upgrade',
                      'Update this Cloud Machine to use schedules.'
                    )
                  : t('schedules.upgrade', 'Update the target machine’s CLI to edit schedules.')
                : undefined
          }
          onSaved={() => open()}
          onCancel={() => open()}
          onOpenSession={openSession}
        />
      )}
    </>
  );
  const body = (
    <ScheduleDetailFrame header={header} tab={showTabs ? tab : undefined} onTabChange={setTab}>
      {showTabs && tab === 'history' && row ? (
        <ScheduleHistory row={row} chat={rowContext?.chat} onOpenSession={openSession} />
      ) : (
        settings
      )}
    </ScheduleDetailFrame>
  );
  const list = (
    <ScheduleListView
      currentUserId={user?.id}
      {...registry}
      selectedId={scheduleId}
      onOpen={open}
      onNew={() => open('new')}
      onToggle={toggle}
      onRun={runFromList}
      onDelete={confirmDelete}
      onClearEnded={confirmClearEnded}
      onOpenSession={openSession}
      insetSafeArea={mobile && insetSafeArea}
      hideHeader={hideHeader}
      query={query}
      contextForRow={contextForRow}
      contentForRow={(item) => scheduledMessageContents.get(item.scheduleId)}
    />
  );
  return (
    <div {...stylex.props(styles.page)} data-settings-surface="">
      <AlertDialog.Root
        open={!!confirmation}
        onOpenChange={(isOpen) => {
          if (!isOpen && !confirmingRef.current) setConfirmation(undefined);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{confirmation?.title}</AlertDialog.Title>
            <AlertDialog.Description>{confirmation?.description}</AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={confirming}>
              {t('schedules.cancel', 'Cancel')}
            </AlertDialog.Cancel>
            <Button
              type="button"
              variant={confirmation?.destructive ? 'destructive' : 'primary'}
              disabled={confirming}
              onClick={() => {
                const current = confirmation;
                if (!current || confirmingRef.current) return;
                confirmingRef.current = true;
                setConfirming(true);
                void (async () => {
                  try {
                    const outcome = await mutate(() => current.accept());
                    if (outcome !== 'escalated') {
                      setConfirmation((active) => (active === current ? undefined : active));
                    }
                  } finally {
                    confirmingRef.current = false;
                    setConfirming(false);
                  }
                })();
              }}
            >
              {confirmation?.confirmLabel ?? t('schedules.confirm', 'Confirm')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      {error ? (
        <p {...stylex.props(styles.errorNotice)} role="alert">
          <span>{error.message}</span>
          {error.machineId ? (
            <Button
              type="button"
              variant="secondary"
              size="small"
              onClick={() => openSettings('machines', { machineId: error.machineId })}
            >
              {t('schedules.openMachineSettings', 'Open machine settings')}
            </Button>
          ) : null}
        </p>
      ) : null}
      <div {...stylex.props(styles.content)}>
        {mobile && scheduleId ? <ScheduleDetailPage>{body}</ScheduleDetailPage> : list}
      </div>
      {mobile ? null : (
        <ScheduleDetailModal
          open={!!scheduleId}
          title={row ? displayTitle(row) : t('schedules.new', 'New schedule')}
          onClose={() => open()}
        >
          {body}
        </ScheduleDetailModal>
      )}
    </div>
  );
}

function ScheduleEditor({
  document,
  disabledReason,
  onSaved,
  onCancel,
  onOpenSession,
}: {
  document?: ScheduleDocument;
  disabledReason?: string;
  onSaved: (id: string) => void;
  onCancel: () => void;
  onOpenSession: (id: string) => void;
}) {
  const { t } = useTranslation();
  const mobile = useIsMobile();
  const activeRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const scope = useResolvedWorkspaceScope();
  const runtime =
    scope.enabled && scope.workspaceId === activeRuntime?.workspaceId ? activeRuntime : null;
  const user = useAtomValue(userAtom);
  const agents = useAtomValue(getAllAgentConfigAtom) as AgentConfigMeta[];
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: true });
  const realOnlineMachineIds = useRealOnlineMachineIds();
  const { machinesById: cloudMachinesById, wakingMachineIds: wakingCloudMachineIds } =
    useWorkspaceCloudMachines();
  const { syncUpsertScheduleAlarm, syncDeleteScheduleAlarm, ensureCloudAlarmSyncReady } =
    useCloudMachineScheduleAlarms();
  const local = useVisibleLocalProjects({ includeMachineFlock: true });
  const repos = useGithubWorkspaceQuery(
    cloudOperations.github.getWorkspaceRepositories,
    runtime ? { workspaceId: runtime.workspaceId } : 'skip'
  ) as { repoFullName?: string; fullName?: string }[] | null | undefined;
  const { openSettings } = useOpenSettings();
  const [agent, setAgent] = useState<AgentRunRef | null>(
    document
      ? {
          ...document.definition.agent,
          agentConfigId: document.definition.agent.agentConfigId as AgentConfigId,
        }
      : null
  );
  const [project, setProject] = useState<ProjectRef | null>(document?.definition.project ?? null);
  const [mcpServerIds, setMcpServerIds] = useState<McpServerId[] | undefined>(
    document?.definition.mcpServerIds
  );
  const [destination, setDestination] = useState<ScheduleDestination>(
    document?.definition.destination ?? DEFAULT_SCHEDULE_DESTINATION
  );
  const mcpCatalog = useWorkspaceCatalog();
  const { roles: workspaceAgentRoles, synced: agentRolesSynced } = useWorkspaceAgentRoles();
  const { resolve: resolveAgentRoleAvailability } = useAgentRoleAvailability(workspaceAgentRoles, {
    ignoreOfflineMachines: true,
  });
  const [agentRoleEditor, setAgentRoleEditor] = useState<AgentRoleEditorState | null>(null);
  const [pendingAgentRoleSelection, setPendingAgentRoleSelection] = useState<AgentRoleId | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [identity] = useState(() => ({
    scheduleId: document?.definition.scheduleId ?? uuid(),
    activationId: uuid(),
    activityId: uuid(),
  }));
  const selected = agents.find((config) => config.id === agent?.agentConfigId);
  const isE2eeWorkspace = runtime?.contentMode === 'e2ee';
  const machineOptions = useMemo(
    () =>
      [...machines.values()]
        .filter(
          (entry) =>
            canUserRunScheduleOnMachine({
              machine: entry,
              userId: user?.id,
              cloudMachinesById,
              isE2eeWorkspace,
            }) &&
            canMachineRunSchedules({
              machine: entry,
              workspaceId: runtime?.workspaceId,
              cloudMachinesById,
            }) &&
            agents.some((config) => config.machineId === entry.id)
        )
        .map((entry) => {
          const cloudMachine = cloudMachinesById.get(entry.id);
          return {
            value: entry.id as MachineId,
            label: entry.name,
            cloud: cloudMachine
              ? buildCloudMachineDisplayInfo({
                  cloudMachine,
                  isRealOnline: realOnlineMachineIds.has(entry.id),
                  isWaking: wakingCloudMachineIds.has(entry.id),
                })
              : null,
          };
        }),
    [
      agents,
      cloudMachinesById,
      isE2eeWorkspace,
      machines,
      realOnlineMachineIds,
      user?.id,
      wakingCloudMachineIds,
    ]
  );
  const [pickedMachineId, setPickedMachineId] = useState<MachineId | null>(null);
  const machineId =
    (selected?.machineId as MachineId | undefined) ??
    pickedMachineId ??
    (machineOptions.length === 1 ? machineOptions[0]!.value : null);
  const machine = machineId ? machines.get(machineId) : undefined;
  const machineAgents = useMemo(
    () =>
      agents
        .filter((config) => config.machineId === machineId)
        .sort((left, right) => left.name.localeCompare(right.name)),
    [agents, machineId]
  );
  const composerAgentRoleItems = useMemo(
    () =>
      buildComposerAgentRoleItems({
        roles: workspaceAgentRoles,
        machineId,
        agentConfigs: machineAgents,
        resolveAvailability: resolveAgentRoleAvailability,
      }),
    [machineAgents, machineId, resolveAgentRoleAvailability, workspaceAgentRoles]
  );
  const selectedRoleItem = useMemo(() => {
    if (!agent?.agentRoleId) return null;
    const item = composerAgentRoleItems.find((entry) => entry.role.id === agent.agentRoleId);
    return item && item.role.agentConfigId === agent.agentConfigId ? item : null;
  }, [agent?.agentConfigId, agent?.agentRoleId, composerAgentRoleItems]);
  const missingSavedRoleName = useMemo(() => {
    if (!agent?.agentRoleId || !agentRolesSynced || selectedRoleItem) return null;
    return agent.agentRoleSnapshot?.name ?? agent.agentRoleId;
  }, [agent?.agentRoleId, agent?.agentRoleSnapshot?.name, agentRolesSynced, selectedRoleItem]);
  const handleAgentRoleSelect = useCallback(
    (roleId: AgentRoleId | null) => {
      if (roleId === null) {
        setAgent((prev) => (prev ? stripScheduleAgentRole(prev) : prev));
        return;
      }
      const item = composerAgentRoleItems.find((entry) => entry.role.id === roleId);
      if (!item || item.availability.kind !== 'available' || !item.agentConfig) return;
      setAgent(buildScheduleAgentRunRefFromRole(item.role, item.agentConfig, machine));
    },
    [composerAgentRoleItems, machine]
  );
  const handleAgentRoleCreate = useCallback(() => {
    setAgentRoleEditor(
      openAgentRoleEditorForCreate(
        buildAgentRoleFormValueFromRunConfig({
          machineId,
          agentConfigId: agent?.agentConfigId ?? null,
          modeId: agent?.modeId ?? null,
          modelId: agent?.modelId ?? null,
          configOptionValues: agent?.configOptionValues,
        })
      )
    );
  }, [agent?.agentConfigId, agent?.configOptionValues, agent?.modeId, agent?.modelId, machineId]);
  const handleAgentRoleEdit = useCallback(
    (roleId: AgentRoleId) => {
      const bound = composerAgentRoleItems.find((entry) => entry.role.id === roleId)?.role;
      const role = workspaceAgentRoles.find((entry) => entry.id === roleId);
      if (bound && role) setAgentRoleEditor(openAgentRoleEditorForEdit(role, bound.machineId));
    },
    [composerAgentRoleItems, workspaceAgentRoles]
  );
  const handleAgentRoleSaved = useCallback(
    (role: AgentRole, { created }: { created: boolean }) => {
      if (created || agent?.agentRoleId === role.id) setPendingAgentRoleSelection(role.id);
    },
    [agent?.agentRoleId]
  );
  useEffect(() => {
    if (!pendingAgentRoleSelection) return;
    const outcome = resolvePendingAgentRoleSelection({
      roleId: pendingAgentRoleSelection,
      items: composerAgentRoleItems,
      isInCatalog: workspaceAgentRoles.some((role) => role.id === pendingAgentRoleSelection),
    });
    if (outcome === 'wait') return;
    setPendingAgentRoleSelection(null);
    if (outcome === 'select') handleAgentRoleSelect(pendingAgentRoleSelection);
  }, [
    composerAgentRoleItems,
    handleAgentRoleSelect,
    pendingAgentRoleSelection,
    workspaceAgentRoles,
  ]);
  const ownedMachines = useMemo(
    () =>
      new Map(
        [...machines].filter(
          ([, entry]) =>
            canUserRunScheduleOnMachine({
              machine: entry,
              userId: user?.id,
              cloudMachinesById,
              isE2eeWorkspace,
            }) &&
            canMachineRunSchedules({
              machine: entry,
              workspaceId: runtime?.workspaceId,
              cloudMachinesById,
            })
        )
      ),
    [cloudMachinesById, isE2eeWorkspace, machines, user?.id]
  );
  const seedAgentOn = (machineMeta: MachineViewMeta, preferredAgentId?: string | null) => {
    const config = pickScheduleAgent({
      landing: { agentId: preferredAgentId, machineId: machineMeta.id },
      agents,
      machines: new Map([[machineMeta.id, machineMeta]]),
    });
    setAgent(config ? seedScheduleAgentRunRef(config, machineMeta) : null);
  };
  const chooseMachine = (next: MachineId) => {
    if (next === machineId) return;
    setPickedMachineId(next);
    // A local project belongs to one machine; an Agent too. If a multi-machine
    // Role is active and also has an available target on the next machine, bind
    // that target; otherwise seed the Agent the chat landing would pick there.
    if (project?.kind === 'local') setProject(null);
    const nextMachine = machines.get(next);
    if (nextMachine && agent?.agentRoleId) {
      const liveRole = workspaceAgentRoles.find((entry) => entry.id === agent.agentRoleId);
      const boundOnNext = liveRole ? bindAgentRoleTarget(liveRole, next) : undefined;
      const nextRoleConfig = boundOnNext
        ? agents.find(
            (config) => config.id === boundOnNext.agentConfigId && config.machineId === next
          )
        : undefined;
      if (
        boundOnNext &&
        nextRoleConfig &&
        resolveAgentRoleAvailability(boundOnNext).kind === 'available'
      ) {
        setAgent(buildScheduleAgentRunRefFromRole(boundOnNext, nextRoleConfig, nextMachine));
        return;
      }
    }
    if (nextMachine) seedAgentOn(nextMachine, agent?.agentConfigId);
    else setAgent(null);
  };
  // A new schedule opens as the chat landing last left things: its machine and
  // Agent with that Agent's remembered model, options and permission. Seeded
  // once, after the catalogs arrive (they can load after the editor mounts).
  const [seeded, setSeeded] = useState(!!document);
  useEffect(() => {
    if (seeded || agent || !user?.id || ownedMachines.size === 0 || agents.length === 0) return;
    setSeeded(true);
    const config = pickScheduleAgent({
      landing: readChatLandingDefaults(runtime?.workspaceId),
      agents,
      machines: ownedMachines,
    });
    if (config) setAgent(seedScheduleAgentRunRef(config, machines.get(config.machineId)));
  }, [agent, agents, machines, ownedMachines, runtime?.workspaceId, seeded, user?.id]);

  // Chats runs may be appended to. Only the person's own, unarchived chats:
  // the daemon refuses any other owner, so offering them would only produce a
  // blocked schedule.
  const sessions = useAtomValue(sessionListAtom);
  const archivedSessions = useAtomValue(archivedSessionListAtom);
  const describeSession = (meta: SessionMeta): PickableSession => ({
    id: meta.id,
    title: meta.title || t('schedules.destination.untitledChat', 'Untitled chat'),
    detail: [
      agents.find((entry) => entry.id === meta.agentConfigId)?.name,
      machines.get(meta.machineId as never)?.name,
    ]
      .filter(Boolean)
      .join(' · '),
  });
  const pickableSessions = useMemo(
    () => sessions.filter((meta) => meta.userId === user?.id).map(describeSession),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- describeSession reads stable atoms
    [sessions, user?.id, agents, machines]
  );
  const ownSessionId =
    destination.kind === 'own_session'
      ? scheduleOwnSessionId(identity.scheduleId, destination.epoch)
      : undefined;
  const destinationMeta =
    destination.kind === 'existing_session'
      ? [...sessions, ...archivedSessions].find((meta) => meta.id === destination.sessionId)
      : ownSessionId
        ? [...sessions, ...archivedSessions].find((meta) => meta.id === ownSessionId)
        : undefined;
  const mentionProject = destination.kind === 'new_session' ? project : destinationMeta?.project;
  const chooseDestination = (next: ScheduleDestination) => {
    setDestination(next);
    if (next.kind === 'existing_session' && next.sessionId) {
      const meta = sessions.find((entry) => entry.id === next.sessionId);
      // Follow the chat's Agent; the person still picks the permission mode.
      if (meta?.agentConfigId && meta.agentConfigId !== agent?.agentConfigId)
        setAgent({ agentConfigId: meta.agentConfigId as AgentConfigId });
    }
    if (next.kind !== 'new_session') setProject(null);
  };
  const machineLocalProjectIds = useMemo(
    () =>
      new Set(
        [...local.projects.values()]
          .filter((entry) => entry.machineId === selected?.machineId)
          .map((entry) => entry.project.id as string)
      ),
    [local.projects, selected?.machineId]
  );
  const inheritsChatMcp =
    destination.kind === 'existing_session' ||
    (destination.kind === 'own_session' && Boolean(destinationMeta));
  const mcpProjectKey = !inheritsChatMcp ? getProjectMcpKey(project, machineId) : undefined;
  const projectMcpPreference = mcpProjectKey
    ? mcpCatalog.projectMcpDefaults[mcpProjectKey]
    : undefined;
  const machineMcpDefault = useMachineMcpDefault(
    !inheritsChatMcp && !projectMcpPreference ? machineId : null
  );
  const defaultMcpIds = useMemo(
    () =>
      getEffectiveDefaultMcpIds(mcpCatalog.servers, {
        project: projectMcpPreference,
        machine: machineMcpDefault.status === 'ready' ? machineMcpDefault.preference : undefined,
      }),
    [machineMcpDefault, mcpCatalog.servers, projectMcpPreference]
  );
  const missingMcpIds = useMemo(
    () => getMissingScheduleMcpIds(mcpServerIds, mcpCatalog.servers, mcpCatalog.synced),
    [mcpCatalog.servers, mcpCatalog.synced, mcpServerIds]
  );
  const mcpMenu = useMemo(
    () =>
      buildScheduleMcpMenu({
        value: mcpServerIds,
        onChange: setMcpServerIds,
        servers: mcpCatalog.servers,
        defaultIds: defaultMcpIds,
        inheritsChatSelection: inheritsChatMcp,
        catalogLoaded: mcpCatalog.loaded,
        catalogSynced: mcpCatalog.synced,
        catalogFailed: mcpCatalog.failed,
        disabled: !!disabledReason,
        onManageMcp: () => openSettings('mcp', { machineId: machineId ?? undefined }),
        t,
      }),
    [
      defaultMcpIds,
      disabledReason,
      inheritsChatMcp,
      mcpCatalog.failed,
      mcpCatalog.loaded,
      mcpCatalog.servers,
      mcpCatalog.synced,
      mcpServerIds,
      openSettings,
      t,
    ]
  );
  const issues = collectScheduleSaveIssues(
    {
      disabledReason,
      workspaceReady: !!runtime,
      userId: user?.id,
      agent,
      agentConfig: selected ?? null,
      machine,
      machineIsCloudMachine: Boolean(
        isHostedCloudMachineTarget({
          machine,
          workspaceId: runtime?.workspaceId,
          cloudMachinesById,
        })
      ),
      machineIsReadyCloudMachine: Boolean(
        machine &&
        canUserRunScheduleOnMachine({
          machine,
          userId: user?.id,
          cloudMachinesById,
          isE2eeWorkspace,
        }) &&
        machine.ownerUserId !== user?.id
      ),
      project,
      machineLocalProjectIds,
      destination,
      mcpServerIds,
      // A chat with no recorded Agent cannot host appended turns; treat it as
      // driven by nothing, which the mismatch check then reports.
      destinationSession: destinationMeta
        ? {
            agentConfigId: destinationMeta.agentConfigId ?? '',
            machineId: destinationMeta.machineId,
          }
        : null,
    },
    t
  );
  const initial: ScheduleFormValue = useMemo(
    () =>
      document
        ? {
            title: document.definition.title,
            prompt: document.prompt,
            trigger: document.definition.trigger,
            misfire: document.definition.misfirePolicy.kind,
            overlap: document.definition.overlapPolicy,
          }
        : newScheduleFormValue(),
    [document]
  );
  const save = async (value: ScheduleFormValue) => {
    if (saving || issues.length || !runtime || !user || !selected || !agent) return;
    const savedWorkspaceId = runtime.workspaceId;
    const isEncrypted = runtime.contentMode === 'e2ee';
    const targetMachine = machines.get(selected.machineId as never);
    const previousMachineId = document?.definition.machineId;
    const previousMachine = previousMachineId
      ? machines.get(previousMachineId as never)
      : undefined;
    setSaving(true);
    setError(undefined);
    try {
      if (!isEncrypted) {
        ensureCloudAlarmSyncReady({
          workspaceId: savedWorkspaceId,
          isEncryptedWorkspace: false,
          targets: [
            { lodyMachineId: selected.machineId, machineOwnerUserId: targetMachine?.ownerUserId },
            ...(previousMachineId && previousMachineId !== selected.machineId
              ? [
                  {
                    lodyMachineId: previousMachineId,
                    machineOwnerUserId: previousMachine?.ownerUserId,
                  },
                ]
              : []),
          ],
        });
      }
      const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
      const savedAgent = reconcileScheduleAgentRunRef(agent, selected, machine);
      const now = getServerNow();
      const targetEnabled = document?.definition.enabled ?? true;
      const didSyncAlarm = !isEncrypted
        ? await syncUpsertScheduleAlarm({
            workspaceId: savedWorkspaceId,
            isEncryptedWorkspace: false,
            lodyMachineId: selected.machineId,
            machineOwnerUserId: targetMachine?.ownerUserId,
            scheduleId: identity.scheduleId,
            enabled: targetEnabled,
            trigger: value.trigger,
            activeFrom: now,
          })
        : false;
      let savedDocument: ScheduleDocument;
      try {
        savedDocument = await runtime.withScheduleStore(
          identity.scheduleId,
          () =>
            new ScheduleRepository(runtime.repo, runtime.workspaceId, {
              protectedContent: runtime.contentMode === 'e2ee',
              signDeclaration: runtime.signScheduleDeclaration,
            }).save({
              ...identity,
              actorId: user.id,
              now,
              create: !document,
              draft: {
                title: value.title,
                prompt: value.prompt,
                trigger: value.trigger,
                machineId: selected.machineId,
                agent: savedAgent,
                ...(project && destination.kind === 'new_session' ? { project } : {}),
                ...(mcpServerIds !== undefined ? { mcpServerIds } : {}),
                destination,
                misfirePolicy: { kind: value.misfire },
                overlapPolicy: value.overlap,
                retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
              },
            }),
          { create: !document }
        );
      } catch (err) {
        if (didSyncAlarm) {
          if (!document || document.definition.machineId !== selected.machineId) {
            void syncDeleteScheduleAlarm({
              workspaceId: savedWorkspaceId,
              isEncryptedWorkspace: false,
              lodyMachineId: selected.machineId,
              machineOwnerUserId: targetMachine?.ownerUserId,
              scheduleId: identity.scheduleId,
            }).catch(() => {});
          } else {
            void syncUpsertScheduleAlarm({
              workspaceId: savedWorkspaceId,
              isEncryptedWorkspace: false,
              lodyMachineId: document.definition.machineId,
              machineOwnerUserId: targetMachine?.ownerUserId,
              scheduleId: document.definition.scheduleId,
              enabled: document.definition.enabled,
              trigger: document.definition.trigger,
              activeFrom: document.definition.activeFrom,
            }).catch(() => {});
          }
        }
        throw err;
      }
      if (
        !isEncrypted &&
        document &&
        document.definition.machineId !== savedDocument.definition.machineId
      ) {
        await syncDeleteScheduleAlarm({
          workspaceId: savedWorkspaceId,
          isEncryptedWorkspace: false,
          lodyMachineId: document.definition.machineId,
          machineOwnerUserId: previousMachine?.ownerUserId,
          scheduleId: savedDocument.definition.scheduleId,
        });
      }
      onSaved(identity.scheduleId);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t('schedules.saveError', 'The schedule could not be saved.')
      );
    } finally {
      setSaving(false);
    }
  };
  // A mark shows next to the control that fixes it; an unfinished choice only
  // once the person tried to save.
  const issuesFor = (field: ScheduleIssueField, revealMissing: boolean) =>
    issues
      .filter((issue) => issue.field === field && (issue.kind === 'invalid' || revealMissing))
      .map((issue) => issue.message);
  const ownSession =
    destination.kind === 'own_session' && destinationMeta ? describeSession(destinationMeta) : null;
  const pickedSession =
    destination.kind === 'existing_session' && destinationMeta
      ? describeSession(destinationMeta)
      : null;
  const note =
    missingSavedRoleName !== null
      ? t(
          'schedules.agentRole.removedHint',
          'The Agent Role “{{name}}” is no longer available on this machine. Saved settings remain in effect until you pick another Role or change the Agent.',
          { name: missingSavedRoleName }
        )
      : missingMcpIds.length > 0
        ? t(
            'schedules.mcp.removedHint',
            'Some selected MCP servers were removed from this workspace. Uncheck them to clean up.'
          )
        : destination.kind !== 'new_session'
          ? undefined
          : project?.kind === 'local' && !project.useWorktree
            ? t(
                'schedules.originalDirectory',
                'Runs share the original directory. Work from other Agents may overlap here.'
              )
            : !project
              ? t(
                  'schedules.chatOnlyHelp',
                  'Without a project each run is a plain chat with the Agent — no repository is checked out.'
                )
              : undefined;
  return (
    <>
      <ScheduleMentionForm
        mentionSource={
          mentionProject?.kind === 'github'
            ? {
                kind: 'github',
                repoFullName: mentionProject.repoFullName,
                issuePrEnabled:
                  repos === undefined ||
                  Boolean(resolveLinkedWorkspaceGitHubRepo(mentionProject.repoFullName, repos)),
              }
            : mentionProject?.kind === 'local' && machineId && runtime
              ? {
                  kind: 'local',
                  machineId,
                  workspaceId: runtime.workspaceId,
                  localProjectId: mentionProject.localProjectId,
                  githubRepoFullName: resolveLinkedWorkspaceGitHubRepo(
                    mentionProject.githubRepoFullName,
                    repos
                  )?.fullName,
                }
              : undefined
        }
        skillAgent={
          selected?.cliType && selected.agentType
            ? {
                magpieGatewayUrl: selected.magpieGatewayUrl,
                cliType: selected.cliType,
                agentType: selected.agentType,
                machineId: selected.machineId,
              }
            : undefined
        }
        stickyFooter
        targetIsCloudMachine={Boolean(machineId && cloudMachinesById.has(machineId))}
        onCancel={onCancel}
        initial={initial}
        saving={saving}
        error={error}
        issues={issues}
        autoFocus={!document}
        timeZone={machine?.timeZone ?? getDeviceTimeZone()}
        clockName={machine?.name}
        contextNote={note}
        onSave={(value) => void save(value)}
        agentBar={({ revealMissing }) => (
          <>
            <AttachmentAddMenu
              isMobile={mobile}
              isLanding
              menuSide="bottom"
              disabled={!!disabledReason}
              mcp={mcpMenu}
            />
            <FieldIssueMark messages={issuesFor('mcp', revealMissing)} />
            <ScheduleAgentControls
              machine={machine}
              agentConfigs={machineAgents}
              value={agent}
              onChange={setAgent}
              agentRoles={
                machine
                  ? {
                      items: composerAgentRoleItems,
                      selectedRoleId: selectedRoleItem?.role.id ?? null,
                      onSelect: handleAgentRoleSelect,
                      onCreate: disabledReason ? undefined : handleAgentRoleCreate,
                      onEdit: disabledReason ? undefined : handleAgentRoleEdit,
                      machine,
                    }
                  : undefined
              }
              disabledReason={
                disabledReason ??
                (machine
                  ? undefined
                  : t('chat.machineSelector.selectFirst', 'Select a machine first'))
              }
            />
            <FieldIssueMark messages={issuesFor('agent', revealMissing)} />
          </>
        )}
        contextBar={({ revealMissing }) => (
          <>
            <DesktopMachineMenu
              value={machineId}
              options={machineOptions}
              selectedLabel={machine?.name}
              onChange={chooseMachine}
              disabled={!!disabledReason}
            />
            <FieldIssueMark messages={issuesFor('machine', revealMissing)} />
            {machine && !machineSupportsSchedulesProtocol(machine) ? (
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => openSettings('machines', { machineId: machine.id })}
              >
                {t('schedules.openMachineSettings', 'Open machine settings')}
              </Button>
            ) : null}
            {destination.kind === 'new_session' ? (
              <>
                <ProjectRefSelector
                  triggerVariant="chip"
                  value={project}
                  onChange={setProject}
                  localProjects={[...local.projects.values()]
                    .filter((entry) => entry.machineId === machineId)
                    .map((entry) => ({
                      key: entry.key,
                      machineId: entry.machineId,
                      localProjectId: entry.project.id,
                      name: entry.project.name,
                      rootPath: entry.project.rootPath,
                    }))}
                  repositories={(repos ?? []).flatMap((r) =>
                    r.repoFullName || r.fullName
                      ? [{ fullName: (r.repoFullName ?? r.fullName)! }]
                      : []
                  )}
                  onAddLocalProject={() =>
                    openSettings('projects', { machineId: machineId ?? undefined })
                  }
                  onConnectGitRepo={() => openSettings('github')}
                />
              </>
            ) : null}
            {project?.kind === 'local' && destination.kind === 'new_session' ? (
              <WorktreeCheckboxPill
                checked={project.useWorktree === true}
                disabled={!!disabledReason}
                onCheckedChange={(checked) => setProject({ ...project, useWorktree: checked })}
              />
            ) : null}
          </>
        )}
        destination={({ revealMissing }) => (
          <ScheduleDestinationRows
            value={destination}
            onChange={chooseDestination}
            sessions={pickableSessions}
            ownSession={ownSession}
            pickedSession={pickedSession}
            onOpenSession={onOpenSession}
            issues={issuesFor('destination', revealMissing)}
            disabled={!!disabledReason}
          />
        )}
      />
      <AgentRoleEditorDialog
        editor={agentRoleEditor}
        accessibleRoles={workspaceAgentRoles}
        onChange={setAgentRoleEditor}
        onClose={() => setAgentRoleEditor(null)}
        onSaved={handleAgentRoleSaved}
        source="schedule_editor"
      />
    </>
  );
}

/**
 * Every run of the open schedule. A new chat per run lists those chats (they
 * carry `SessionMeta.scheduleId`); a schedule that posts into one chat reads
 * its runs from that chat, where each run's turn carries `scheduleRun`.
 */
function ScheduleHistory({
  row,
  chat,
  onOpenSession,
}: {
  row: ScheduleRegistryRow;
  chat?: ScheduleRowContext['chat'];
  onOpenSession: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const sessions = useAtomValue(sessionListAtom);
  const archived = useAtomValue(archivedSessionListAtom);
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: true });
  const zone = triggerTimeZone(row.trigger, machines.get(row.machineId as never)?.timeZone);
  const now = getServerNow();
  const when = (at: number) => formatUpcoming(at, zone, now, i18n.language);
  const inChat = row.destination.kind !== 'new_session';
  const chatRuns = useScheduleChatRuns(chat?.sessionId, row.scheduleId, inChat);
  const runs: ScheduleRunEntry[] = inChat
    ? chatRuns.runs.map((run, index) => ({
        id: run.turnId,
        title: t('schedules.history.runNumber', 'Run {{count}}', {
          count: chatRuns.runs.length - index,
        }),
        when: when(Date.parse(run.timestamp)),
        state: run.state,
        sessionId: chat!.sessionId!,
      }))
    : [...sessions, ...archived]
        .filter((s) => s.scheduleId === row.scheduleId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 100)
        .map((s) => ({
          id: s.id,
          title: s.title || t('schedules.openRun', 'Open run'),
          when: when(Date.parse(s.createdAt)),
          state: s.processingUserMsgId ? 'running' : 'done',
          sessionId: s.id,
        }));
  return (
    <ScheduleRunList
      runs={runs}
      loading={inChat && chatRuns.loading}
      chat={inChat ? chat : undefined}
      onOpen={onOpenSession}
    />
  );
}

/** Also guards deep links, before the editor can subscribe or start writes. */
export function SchedulesWorkspace(props: Parameters<typeof SupportedSchedulesWorkspace>[0]) {
  const allowed = useWorkspaceFeature('schedules');
  return allowed ? (
    <SupportedSchedulesWorkspace {...props} />
  ) : (
    <WorkspaceFeatureNotice feature="schedules" />
  );
}

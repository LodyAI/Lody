import {
  readLatestTurn,
  readSessionHistoryMetadata,
  type SessionHistoryReader,
} from '@lody/shared/session-data';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { atom, useAtomValue } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { ArrowUpRight, CalendarClock } from 'lucide-react';
import { v4 as uuid } from 'uuid';
import {
  applyScheduleEditProposal,
  formatAgentRoleLabel,
  scheduleEditProposalActivityId,
  applyScheduleRecurrence,
  defaultScheduleRecurrence,
  getServerNow,
  resolveSessionConversationConfig,
  withScheduleRecurrenceTimeZone,
  type ScheduleDestination,
  type ScheduleRecurrence,
  type ScheduleTrigger,
  getDeviceTimeZone,
  scheduleContentRevision,
  scheduleProposalRuleToRecurrence,
  scheduleProposalRuleToTrigger,
  getSessionRoomId,
  type AgentConfigMeta,
  type MachineId,
  type ScheduleEditProposalMeta,
  type ScheduleProposalMeta,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useScheduleDocument, useSchedules } from '@/hooks/use-schedules';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import { workspaceCloudMachinesByIdAtom } from '@/atoms/cloud-machines';
import { canUserRunScheduleOnMachine, isHostedCloudMachineTarget } from '@/lib/cloud-machines';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import {
  isShortIntervalForCloudRecurrence,
  useCloudMachineScheduleAlarms,
} from '@/hooks/use-cloud-machine-schedule-alarms';
import { text } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Tabs } from '@lody/ui/tabs';
import { Textarea } from '@lody/ui/textarea';
import { settingsCard } from '@/components/settings/compact-layout';
import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import { describeDestination, describeRecurrence, describeTrigger } from './schedule-format';
import { diffPromptLines } from './schedule-prompt-diff';
import {
  resolveScheduleProposalTarget,
  type ProposalConversation,
  type ProposalTargetProblem,
} from './schedule-proposal-target';
import { PropertyRow, scheduleCardProps } from './schedule-property-row';
import { ScheduleRecurrenceEditor } from './schedule-recurrence-editor';
import { collectScheduleSaveBlockers } from './schedule-save-blockers';

const DARK =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

async function readProposalConversationHistory(reader: SessionHistoryReader) {
  if (reader.readMetadata) return await reader.readMetadata();
  if (reader.readLatestDirectoryPage && reader.readOlderDirectoryPage) {
    const latest = await readLatestTurn(reader, 'user');
    return latest ? [latest] : [];
  }
  return await readSessionHistoryMetadata(reader);
}
const COLOR_MIX = '@supports (color: color-mix(in lab, red, red))';
const noSessionMeta = atom<SessionMeta | undefined>(undefined);

const styles = stylex.create({
  receipt: {
    display: 'flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: { default: 'hsl(var(--border) / 1)', [DARK]: 'transparent' },
    borderRadius: 'var(--radius-lg)',
    backgroundColor: {
      default: 'hsl(var(--card) / 1)',
      [DARK]: {
        default: 'hsl(var(--foreground) / 1)',
        [COLOR_MIX]: 'color-mix(in oklab, hsl(var(--foreground) / 1) 4%, transparent)',
      },
    },
    paddingInline: 'calc(var(--spacing) * 3)',
    paddingBlock: 'calc(var(--spacing) * 2)',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: 'hsl(var(--muted-foreground) / 1)',
    boxShadow: {
      default: '0 0.5px 1px 1px rgba(0, 0, 0, 0.03)',
      [DARK]: 'none',
    },
  },
  receiptTitle: {
    minWidth: 0,
    flex: '1',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'hsl(var(--foreground) / 1)',
  },
  dismissed: {
    display: 'flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: {
      default: 'hsl(var(--border) / 1)',
      [DARK]: {
        default: 'hsl(var(--foreground) / 1)',
        [COLOR_MIX]: 'color-mix(in oklab, hsl(var(--foreground) / 1) 10%, transparent)',
      },
    },
    borderRadius: 'var(--radius-lg)',
    paddingInline: 'calc(var(--spacing) * 3)',
    paddingBlock: 'calc(var(--spacing) * 2)',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  dismissedTitle: {
    minWidth: 0,
    flex: '1',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textDecorationLine: 'line-through',
  },
  proposalCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'calc(var(--spacing) * 2.5)',
    overflow: 'hidden',
    padding: 'calc(var(--spacing) * 3)',
  },
  proposalHeading: {
    display: 'flex',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  proposedBy: {
    marginLeft: 'auto',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  proposalTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    overflowWrap: 'anywhere',
  },
  promptPreview: {
    maxHeight: 'calc(var(--spacing) * 40)',
    overflowY: 'auto',
    borderRadius: 'var(--radius-md)',
    backgroundColor: {
      default: 'hsl(var(--foreground) / 1)',
      [COLOR_MIX]: 'color-mix(in oklab, hsl(var(--foreground) / 1) 3%, transparent)',
      [DARK]: {
        default: 'color-mix(in srgb, #fff 4%, transparent)',
        [COLOR_MIX]: 'color-mix(in oklab, var(--color-white) 4%, transparent)',
      },
    },
    paddingInline: 'calc(var(--spacing) * 2.5)',
    paddingBlock: 'calc(var(--spacing) * 2)',
  },
  proposalRows: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'baseline',
    columnGap: 'calc(var(--spacing) * 3)',
    rowGap: 'calc(var(--spacing) * 1)',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  proposalLabel: { color: 'hsl(var(--muted-foreground) / 1)' },
  proposalValue: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  chatLink: {
    maxWidth: '100%',
    minWidth: 0,
    justifyContent: 'flex-start',
    gap: 'calc(var(--spacing) * 1)',
    verticalAlign: 'baseline',
  },
  chatLinkLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  chatLinkIcon: {
    width: 'calc(var(--spacing) * 3.5)',
    height: 'calc(var(--spacing) * 3.5)',
    flexShrink: 0,
    color: 'hsl(var(--muted-foreground) / 1)',
  },
  contents: { display: 'contents' },
  reasons: {
    margin: 0,
    padding: 0,
    listStyleType: 'none',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: 'hsl(var(--status-warning) / 1)',
  },
  reason: { marginBlockEnd: { default: 'calc(var(--spacing) * 0.5)', ':last-child': 0 } },
  actions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 'calc(var(--spacing) * 2)',
  },
  icon: { width: 'calc(var(--spacing) * 3.5)', height: 'calc(var(--spacing) * 3.5)' },
  was: {
    marginInlineEnd: 'calc(var(--spacing) * 1.5)',
    color: 'hsl(var(--muted-foreground) / 1)',
    textDecorationLine: 'line-through',
  },
  now: { textDecorationLine: 'none' },
  diffLine: {
    display: 'block',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textDecorationLine: 'none',
  },
  add: { backgroundColor: 'hsl(var(--status-success) / 0.16)' },
  del: {
    backgroundColor: 'hsl(var(--status-danger) / 0.16)',
    color: 'hsl(var(--muted-foreground) / 1)',
    textDecorationLine: 'line-through',
  },
  gap: { color: 'hsl(var(--muted-foreground) / 1)', textAlign: 'center' },
});

/** What both proposal cards share: the runtime on screen, the outcome write and navigation. */
function useProposalCard<Meta>({
  sessionId,
  entryId,
  itemIndex,
}: Pick<ScheduleProposalNoticeProps, 'sessionId' | 'entryId' | 'itemIndex'>) {
  const navigate = useNavigate();
  const slug = useAtomValue(currentWorkspaceSlugAtom);
  const activeRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const scope = useResolvedWorkspaceScope();
  const runtime =
    scope.enabled && scope.workspaceId === activeRuntime?.workspaceId ? activeRuntime : null;
  const readOutcome = useCallback(async () => {
    if (!runtime) return undefined;
    const read = await runtime.withSessionStore(sessionId, (store) =>
      store.sessionData.history.readTurn(entryId)
    );
    if (read.state !== 'ready') throw new Error('The proposal could not be read.');
    const item = Array.isArray(read.turn.items) ? read.turn.items[itemIndex] : undefined;
    if (!item || typeof item !== 'object') throw new Error('The proposal could not be read.');
    return (item as { meta?: { outcome?: string } }).meta?.outcome;
  }, [entryId, itemIndex, runtime, sessionId]);
  const writeOutcome = useCallback(
    async (next: Meta) => {
      if (!runtime) return;
      const read = await runtime.withSessionStore(sessionId, (store) =>
        store.sessionData.history.readTurn(entryId)
      );
      // Never return quietly: the schedule may already exist, and a card that
      // does not change reads as a Create button that does nothing.
      if (read.state !== 'ready') throw new Error('The proposal could not be read.');
      const entry = read.turn;
      const items = Array.isArray(entry.items) ? [...(entry.items as unknown[])] : [];
      const item = items[itemIndex];
      if (!item || typeof item !== 'object') throw new Error('The proposal could not be read.');
      items[itemIndex] = { ...(item as Record<string, unknown>), meta: next };
      const nextEntry = { ...entry, items } as unknown as Parameters<
        typeof runtime.writer.updateSessionHistory
      >[2];
      await runtime.writer.updateSessionHistory(sessionId, entryId, nextEntry);
    },
    [entryId, itemIndex, runtime, sessionId]
  );
  const openSchedule = useCallback(
    (scheduleId: string) => {
      if (slug)
        void navigate({
          to: '/$workspaceName/schedules/$scheduleId',
          params: { workspaceName: slug, scheduleId },
        });
    },
    [navigate, slug]
  );
  return { runtime, slug, navigate, readOutcome, writeOutcome, openSchedule };
}

export type ScheduleProposalNoticeProps = {
  meta: ScheduleProposalMeta;
  sessionId: SessionId;
  /** History entry carrying this notice, so the outcome can be written back. */
  entryId: string;
  itemIndex: number;
  onNavigateSession?: (target: SessionNavigationTarget) => void;
};

/**
 * An agent's proposal to schedule a task, rendered inline in the conversation.
 *
 * Pressing Create IS the creation — there is no form afterwards. The card
 * therefore shows exactly what will be created: the rule in words, where runs
 * go, and the Agent, mode and project it resolved (this conversation's unless
 * the person named others), and it refuses with the same reasons the editor
 * would rather than creating something that could not run.
 *
 * Before creating, Edit turns the card itself into a small form for the name,
 * the prompt and the time rule. The edits live in the card only — the notice
 * keeps the Agent's proposal, so a retried proposal still matches it — and
 * once created the card is a receipt with nothing left to edit.
 */
export function ScheduleProposalNotice({
  meta,
  sessionId,
  entryId,
  itemIndex,
  onNavigateSession,
}: ScheduleProposalNoticeProps) {
  const { t, i18n } = useTranslation();
  const user = useAtomValue(userAtom);
  const { runtime, slug, navigate, writeOutcome, openSchedule } =
    useProposalCard<ScheduleProposalMeta>({
      sessionId,
      entryId,
      itemIndex,
    });
  const session = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(sessionId)));
  const agents = useAtomValue(getAllAgentConfigAtom) as AgentConfigMeta[];
  const { roles } = useWorkspaceAgentRoles();
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: true });
  const { machinesById: cloudMachinesById } = useWorkspaceCloudMachines();
  const { syncUpsertScheduleAlarm, syncDeleteScheduleAlarm } = useCloudMachineScheduleAlarms();
  const local = useVisibleLocalProjects({ includeMachineFlock: true });
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  // The person's edits, once they pressed Edit; the proposal itself otherwise.
  const [edit, setEdit] = useState<{
    title: string;
    prompt: string;
    manual: boolean;
    recurrence: ScheduleRecurrence;
  } | null>(null);
  // The conversation's effective run config (mode, model, options) lives in
  // its history, not its meta. It has to be read for DISPLAY too: the card
  // decides whether Create is allowed from it, and the same Agent with no mode
  // would otherwise sit behind "choose a permission mode" forever.
  const [runConfig, setRunConfig] = useState<ProposalConversation['runConfig']>({});
  useEffect(() => {
    if (!runtime) return undefined;
    let cancelled = false;
    void runtime
      .withSessionStore(sessionId, (store) =>
        readProposalConversationHistory(store.sessionData.history)
      )
      .then((history) => {
        if (cancelled) return;
        const config = resolveSessionConversationConfig(history);
        setRunConfig({
          modeId: config.modeId,
          modelId: config.modelId,
          configOptionValues: config.configOptionValues,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [runtime, sessionId]);
  const resolved = useMemo(
    () =>
      resolveScheduleProposalTarget({
        meta,
        conversation: session ? { session, runConfig } : null,
        agents,
        roles,
      }),
    [agents, meta, roles, runConfig, session]
  );
  const target = resolved.ok ? resolved.target : null;
  const destination: ScheduleDestination =
    target?.destination ??
    (meta.destination?.kind === 'own_session'
      ? { kind: 'own_session', epoch: 0 }
      : meta.destination?.kind === 'existing_session'
        ? { kind: 'existing_session', sessionId: meta.destination.sessionId }
        : { kind: 'new_session' });
  const destinationSessionId =
    destination.kind === 'existing_session' && destination.sessionId !== sessionId
      ? (destination.sessionId as SessionId)
      : null;
  const destinationSession = useAtomValue(
    destinationSessionId
      ? sessionMetaAtomFamily(getSessionRoomId(destinationSessionId))
      : noSessionMeta
  );
  const machine = target ? machines.get(target.agentConfig.machineId) : undefined;
  // A rule the agent proposed without a zone runs on the target machine's clock.
  const machineTimeZone = machine?.timeZone ?? getDeviceTimeZone();
  const proposedRecurrence = useMemo(
    () => scheduleProposalRuleToRecurrence(meta.rule, machineTimeZone),
    [machineTimeZone, meta.rule]
  );
  const title = edit?.title ?? meta.title;
  const prompt = edit?.prompt ?? meta.prompt;
  // The rule that will be created, on the target machine's clock (null = manual).
  const recurrence = edit
    ? edit.manual
      ? null
      : withScheduleRecurrenceTimeZone(edit.recurrence, machineTimeZone)
    : proposedRecurrence;
  const startEditing = () => {
    setEdit(
      (current) =>
        current ?? {
          title: meta.title,
          prompt: meta.prompt,
          manual: proposedRecurrence === null,
          recurrence: proposedRecurrence ?? defaultScheduleRecurrence(machineTimeZone),
        }
    );
    setEditing(true);
  };
  // What an edited rule cannot become, said the way the editor says it.
  const editProblems = (() => {
    if (!edit) return [];
    const problems: string[] = [];
    if (!edit.title.trim()) problems.push(t('schedules.requireName', 'Enter a schedule name.'));
    if (!edit.prompt.trim())
      problems.push(t('schedules.requirePrompt', 'Describe what the Agent should do.'));
    if (recurrence) {
      try {
        applyScheduleRecurrence(recurrence, getServerNow());
      } catch {
        problems.push(
          recurrence.kind === 'weekly' && recurrence.weekdays.length === 0
            ? t('schedules.requireWeekday', 'Choose at least one day of the week.')
            : recurrence.kind === 'monthly' && recurrence.days.length === 0
              ? t('schedules.requireMonthDay', 'Choose at least one day of the month.')
              : t('schedules.invalidTime', 'Check the time rule and time zone.')
        );
      }
    }
    return problems;
  })();
  const machineLocalProjectIds = useMemo(
    () =>
      new Set(
        [...local.projects.values()]
          .filter((entry) => entry.machineId === target?.agentConfig.machineId)
          .map((entry) => entry.project.id as string)
      ),
    [local.projects, target?.agentConfig.machineId]
  );
  const blockers = target
    ? collectScheduleSaveBlockers(
        {
          workspaceReady: !!runtime,
          userId: user?.id,
          agent: target.agent,
          agentConfig: target.agentConfig,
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
              isE2eeWorkspace: runtime?.contentMode === 'e2ee',
            }) &&
            machine.ownerUserId !== user?.id
          ),
          project: target.project,
          machineLocalProjectIds,
          destination: target.destination,
        },
        t
      )
    : [];
  const problem: ProposalTargetProblem | null = resolved.ok ? null : resolved.problem;

  const create = useCallback(() => {
    void (async () => {
      if (!runtime || !user || !target || !session) return;
      setBusy(true);
      try {
        // Re-resolve from history at click time, so a mode changed since the
        // card rendered is the one that gets persisted.
        const history = await runtime.withSessionStore(sessionId, (store) =>
          readProposalConversationHistory(store.sessionData.history)
        );
        const latest = resolveSessionConversationConfig(history);
        const final = resolveScheduleProposalTarget({
          meta,
          conversation: {
            session,
            runConfig: {
              modeId: latest.modeId,
              modelId: latest.modelId,
              configOptionValues: latest.configOptionValues,
            },
          },
          agents,
          roles,
        });
        if (!final.ok) return;
        const latestMachine = machines.get(final.target.agentConfig.machineId);
        const now = getServerNow();
        const clock = latestMachine?.timeZone ?? getDeviceTimeZone();
        const trigger: ScheduleTrigger = edit
          ? edit.manual
            ? { kind: 'manual' }
            : applyScheduleRecurrence(withScheduleRecurrenceTimeZone(edit.recurrence, clock), now)
          : scheduleProposalRuleToTrigger(meta.rule, now, clock);
        // The proposal id is the schedule id, so a double click or a retried
        // write cannot create two schedules.
        const scheduleId = meta.proposalId;
        const savedWorkspaceId = runtime.workspaceId;
        const isEncrypted = runtime.contentMode === 'e2ee';
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const didSyncAlarm = !isEncrypted
          ? await syncUpsertScheduleAlarm({
              workspaceId: savedWorkspaceId,
              isEncryptedWorkspace: false,
              lodyMachineId: final.target.agentConfig.machineId,
              machineOwnerUserId: latestMachine?.ownerUserId,
              scheduleId,
              enabled: true,
              trigger,
              activeFrom: now,
            })
          : false;
        try {
          await runtime.withScheduleStore(
            scheduleId,
            () =>
              new ScheduleRepository(runtime.repo, runtime.workspaceId, {
                protectedContent: runtime.contentMode === 'e2ee',
                signDeclaration: runtime.signScheduleDeclaration,
              }).save({
                scheduleId,
                activationId: uuid(),
                activityId: `proposal-${meta.proposalId}`,
                actorId: user.id,
                now,
                create: true,
                draft: {
                  title: title.trim(),
                  prompt,
                  trigger,
                  machineId: final.target.agentConfig.machineId,
                  agent: final.target.agent,
                  ...(final.target.project ? { project: final.target.project } : {}),
                  destination: final.target.destination,
                  misfirePolicy: { kind: 'run_once' },
                  overlapPolicy: 'queue_one',
                  retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
                },
              }),
            { create: true }
          );
        } catch (saveError) {
          if (didSyncAlarm) {
            void syncDeleteScheduleAlarm({
              workspaceId: savedWorkspaceId,
              isEncryptedWorkspace: false,
              lodyMachineId: final.target.agentConfig.machineId,
              machineOwnerUserId: latestMachine?.ownerUserId,
              scheduleId,
            }).catch(() => {});
          }
          throw saveError;
        }
        await writeOutcome({ ...meta, outcome: 'created', scheduleId });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    })();
  }, [
    agents,
    edit,
    machines,
    meta,
    prompt,
    roles,
    runtime,
    session,
    sessionId,
    syncUpsertScheduleAlarm,
    target,
    title,
    user,
    writeOutcome,
  ]);

  const dismiss = useCallback(() => {
    void (async () => {
      setBusy(true);
      try {
        await writeOutcome({ ...meta, outcome: 'dismissed' });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    })();
  }, [meta, writeOutcome]);

  if (meta.outcome === 'created') {
    return (
      <div data-settings-surface="" {...stylex.props(styles.receipt)}>
        <CalendarClock {...stylex.props(styles.icon)} />
        <span>{t('schedules.proposal.created', 'Scheduled task created')}</span>
        <span {...stylex.props(styles.receiptTitle)}>{meta.title}</span>
        {meta.scheduleId ? (
          <Button size="small" variant="ghost" onClick={() => openSchedule(meta.scheduleId!)}>
            {t('schedules.proposal.open', 'Open')}
          </Button>
        ) : null}
      </div>
    );
  }
  if (meta.outcome === 'dismissed') {
    return (
      <div {...stylex.props(styles.dismissed)}>
        <CalendarClock {...stylex.props(styles.icon)} />
        <span>{t('schedules.proposal.dismissed', 'Proposal ignored')}</span>
        <span {...stylex.props(styles.dismissedTitle)}>{meta.title}</span>
      </div>
    );
  }

  const problemText: Record<ProposalTargetProblem, string> = {
    role_not_found: t('schedules.proposal.roleNotFound', 'The named Agent Role no longer exists.'),
    role_machine_required: t(
      'schedules.proposal.roleMachineRequired',
      'That Agent Role runs on several machines; name the machine to use.'
    ),
    agent_not_found: t('schedules.proposal.agentNotFound', 'The named Agent is not available.'),
    machine_mismatch: t(
      'schedules.proposal.machineMismatch',
      'That Agent does not run on the named machine.'
    ),
    no_agent: t('schedules.proposal.noAgent', 'This conversation has no Agent to run with.'),
  };
  const reasons = problem ? [problemText[problem]] : [...editProblems, ...blockers];
  const destinationValue: ReactNode = (() => {
    if (destination.kind === 'existing_session') {
      if (destination.sessionId === sessionId) {
        return t('schedules.destination.currentChat', 'Current chat');
      }
      const chatTitle =
        destinationSession?.title?.trim() ||
        t('schedules.destination.untitledChat', 'Untitled chat');
      if (onNavigateSession || slug) {
        return (
          <Button
            type="button"
            variant="link"
            fontSize="inherit"
            fontWeight={400}
            xstyle={styles.chatLink}
            title={t('schedules.openChat', 'Open chat “{{title}}”', { title: chatTitle })}
            onClick={() => {
              if (onNavigateSession) {
                onNavigateSession({ sessionId: destination.sessionId as SessionId });
              } else if (slug) {
                void navigate({
                  to: '/$workspaceName/sessions/$sessionId',
                  params: { workspaceName: slug, sessionId: destination.sessionId as SessionId },
                });
              }
            }}
          >
            <span {...stylex.props(styles.chatLinkLabel)}>{chatTitle}</span>
            <ArrowUpRight {...stylex.props(styles.chatLinkIcon)} aria-hidden="true" />
          </Button>
        );
      }
      return chatTitle;
    }
    return describeDestination(destination, t);
  })();
  const rows: [string, ReactNode][] = [
    // While editing, the rule has its own controls above.
    ...(editing
      ? []
      : [
          [
            t('schedules.trigger.label', 'Trigger'),
            recurrence
              ? describeRecurrence(recurrence, t, i18n.language, machineTimeZone)
              : t('schedules.trigger.manual', 'Manual'),
          ] as [string, ReactNode],
        ]),
    [t('schedules.sendTo', 'Send to'), destinationValue],
    [
      t('schedules.agent', 'Agent'),
      target
        ? [
            target.role ? formatAgentRoleLabel(target.role) : null,
            target.agentConfig.name,
            machine?.name,
          ]
            .filter(Boolean)
            .join(' · ')
        : '—',
    ],
    ...(target?.project
      ? [
          [
            t('schedules.project', 'Project'),
            target.project.kind === 'github'
              ? target.project.repoFullName
              : target.project.kind === 'gitlab'
                ? target.project.remoteRepo.repoPath
                : ([...local.projects.values()].find(
                    (entry) =>
                      entry.project.id ===
                      (target.project as { localProjectId: string }).localProjectId
                  )?.project.name ?? target.project.localProjectId),
          ] as [string, ReactNode],
        ]
      : []),
  ];

  return (
    <div data-settings-surface="" {...stylex.props(settingsCard, styles.proposalCard)}>
      <div {...stylex.props(styles.proposalHeading)}>
        <CalendarClock {...stylex.props(styles.icon)} />
        <span>{t('schedules.proposal.title', 'Schedule this task?')}</span>
        {meta.proposedBy?.name ? (
          <span {...stylex.props(styles.proposedBy)}>
            {t('schedules.proposal.by', 'Proposed by {{name}}', { name: meta.proposedBy.name })}
          </span>
        ) : null}
      </div>
      {editing && edit ? (
        <>
          <Input
            size="small"
            aria-label={t('schedules.name', 'Name')}
            placeholder={t('schedules.namePlaceholder', 'Name this scheduled task')}
            maxLength={200}
            value={edit.title}
            onChange={(event) => setEdit({ ...edit, title: event.target.value })}
          />
          <Textarea
            rows={4}
            resize="vertical"
            aria-label={t('schedules.prompt', 'What should the Agent do?')}
            value={edit.prompt}
            onChange={(event) => setEdit({ ...edit, prompt: event.target.value })}
          />
          <div {...scheduleCardProps()}>
            <PropertyRow label={t('schedules.trigger.label', 'Trigger')}>
              <Tabs.Root
                value={edit.manual ? 'manual' : 'timed'}
                onValueChange={(next) => setEdit({ ...edit, manual: next === 'manual' })}
              >
                <Tabs.List size="small">
                  <Tabs.Tab value="timed">{t('schedules.trigger.timed', 'On a schedule')}</Tabs.Tab>
                  <Tabs.Tab value="manual">{t('schedules.trigger.manual', 'Manual')}</Tabs.Tab>
                </Tabs.List>
              </Tabs.Root>
            </PropertyRow>
            {edit.manual ? null : (
              <ScheduleRecurrenceEditor
                value={withScheduleRecurrenceTimeZone(edit.recurrence, machineTimeZone)}
                onChange={(next) => setEdit({ ...edit, recurrence: next })}
                now={getServerNow()}
                timeZone={machineTimeZone}
                targetIsCloudMachine={Boolean(
                  target && cloudMachinesById.has(target.agentConfig.machineId)
                )}
              />
            )}
          </div>
        </>
      ) : (
        <>
          <p {...stylex.props(styles.proposalTitle)}>{title}</p>
          <div {...stylex.props(styles.promptPreview)}>
            <MarkdownRenderer text={prompt} size="sm" />
          </div>
        </>
      )}
      <dl {...stylex.props(styles.proposalRows)}>
        {rows.map(([label, value]) => (
          <div key={label} {...stylex.props(styles.contents)}>
            <dt {...stylex.props(styles.proposalLabel)}>{label}</dt>
            <dd {...stylex.props(styles.proposalValue)}>{value}</dd>
          </div>
        ))}
      </dl>
      {!editing &&
      recurrence &&
      target &&
      cloudMachinesById.has(target.agentConfig.machineId) &&
      isShortIntervalForCloudRecurrence(recurrence) ? (
        <p role="note" {...stylex.props(styles.reason)}>
          {t(
            'schedules.cloudMachineShortIntervalHint',
            'Cloud machines sleep automatically after 5 minutes of idle time. Intervals under 10 minutes will keep this cloud machine running continuously.'
          )}
        </p>
      ) : null}
      {reasons.length ? (
        <ul {...stylex.props(styles.reasons)} aria-live="polite">
          {reasons.map((reason) => (
            <li key={reason} {...stylex.props(styles.reason)}>
              {reason}
            </li>
          ))}
        </ul>
      ) : null}
      <div {...stylex.props(styles.actions)}>
        <Button size="small" variant="ghost" disabled={busy} onClick={dismiss}>
          {t('schedules.proposal.dismiss', 'Ignore')}
        </Button>
        {editing ? (
          <Button
            size="small"
            variant="secondary"
            disabled={busy}
            onClick={() => setEditing(false)}
          >
            {t('schedules.proposal.doneEditing', 'Done')}
          </Button>
        ) : (
          <Button size="small" variant="secondary" disabled={busy} onClick={startEditing}>
            {t('schedules.proposal.edit', 'Edit')}
          </Button>
        )}
        <Button
          size="small"
          variant="primary"
          disabled={busy || reasons.length > 0 || !target}
          onClick={create}
        >
          {t('schedules.proposal.create', 'Create')}
        </Button>
      </div>
    </div>
  );
}

/**
 * An agent's proposal to change an existing schedule. The card follows the live
 * schedule: it shows each current value beside the proposed one, and Apply saves
 * through the editor's repository path unless the schedule was edited since.
 */
export function ScheduleEditProposalNotice({
  meta,
  ...notice
}: Omit<ScheduleProposalNoticeProps, 'meta'> & { meta: ScheduleEditProposalMeta }) {
  const { t, i18n } = useTranslation();
  const user = useAtomValue(userAtom);
  const { runtime, readOutcome, writeOutcome, openSchedule } =
    useProposalCard<ScheduleEditProposalMeta>(notice);
  const agents = useAtomValue(getAllAgentConfigAtom) as AgentConfigMeta[];
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: true });
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const local = useVisibleLocalProjects({ includeMachineFlock: true });
  const { document, ready } = useScheduleDocument(meta.outcome ? undefined : meta.scheduleId);
  const { syncUpsertScheduleAlarm } = useCloudMachineScheduleAlarms();
  const registry = useSchedules();
  const [busy, setBusy] = useState(false);
  const { patch } = meta;
  const activityId = scheduleEditProposalActivityId(notice.sessionId, meta.proposalId);
  const diff = useMemo(
    () =>
      document && patch.prompt !== undefined
        ? diffPromptLines(document.prompt, patch.prompt)
        : null,
    [document?.prompt, patch.prompt]
  );
  const stale = t(
    'schedules.editProposal.stale',
    'This scheduled task was edited after the proposal. Ask the Agent for a new one.'
  );
  const ownerId =
    document?.definition.ownerId ??
    registry.rows.find((row) => row.scheduleId === meta.scheduleId)?.ownerId;
  const notOwner = !!ownerId && ownerId !== user?.id;

  const decide = (outcome: 'applied' | 'dismissed') => {
    void (async () => {
      if (!runtime || !user) return;
      setBusy(true);
      try {
        if (await readOutcome()) return;
        if (outcome === 'applied') {
          const savedWorkspaceId = runtime.workspaceId;
          const isEncrypted = runtime.contentMode === 'e2ee';
          const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
          const now = getServerNow();
          const currentDoc = document;
          const previewDraft = currentDoc
            ? applyScheduleEditProposal(meta, currentDoc, now, machineTimeZone, activityId)
            : null;
          if (!previewDraft || !currentDoc) throw new Error(stale);
          const targetMachine = machines.get(previewDraft.machineId as MachineId);
          const didSyncAlarm = !isEncrypted
            ? await syncUpsertScheduleAlarm({
                workspaceId: savedWorkspaceId,
                isEncryptedWorkspace: false,
                lodyMachineId: previewDraft.machineId,
                machineOwnerUserId: targetMachine?.ownerUserId,
                scheduleId: meta.scheduleId,
                enabled: currentDoc.definition.enabled,
                trigger: previewDraft.trigger,
                activeFrom: now,
              })
            : false;
          try {
            await runtime.withScheduleStore(meta.scheduleId, async () => {
              const repository = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
                protectedContent: runtime.contentMode === 'e2ee',
                signDeclaration: runtime.signScheduleDeclaration,
              });
              const latest = await repository.read(meta.scheduleId);
              if (!latest)
                throw new Error(
                  t('schedules.notFound', 'This schedule is unavailable or deleted.')
                );
              const draft = applyScheduleEditProposal(
                meta,
                latest,
                now,
                machines.get(latest.definition.machineId as MachineId)?.timeZone ??
                  getDeviceTimeZone(),
                activityId
              );
              if (!draft) throw new Error(stale);
              return repository.save({
                scheduleId: meta.scheduleId,
                draft,
                actorId: user.id,
                now,
                activationId: uuid(),
                activityId,
              });
            });
          } catch (saveError) {
            if (didSyncAlarm) {
              void syncUpsertScheduleAlarm({
                workspaceId: savedWorkspaceId,
                isEncryptedWorkspace: false,
                lodyMachineId: currentDoc.definition.machineId,
                machineOwnerUserId: machines.get(currentDoc.definition.machineId as MachineId)
                  ?.ownerUserId,
                scheduleId: meta.scheduleId,
                enabled: currentDoc.definition.enabled,
                trigger: currentDoc.definition.trigger,
                activeFrom: currentDoc.definition.activeFrom,
              }).catch(() => {});
            }
            throw saveError;
          }
        } else if (notOwner) {
          throw new Error(t('schedules.ownerOnly', 'Only the schedule owner can save changes.'));
        }
        await writeOutcome({ ...meta, outcome });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    })();
  };

  if (meta.outcome) {
    const applied = meta.outcome === 'applied';
    return (
      <div
        {...(applied ? { 'data-settings-surface': '' } : {})}
        {...stylex.props(applied ? styles.receipt : styles.dismissed)}
      >
        <CalendarClock {...stylex.props(styles.icon)} />
        <span>
          {applied
            ? t('schedules.editProposal.applied', 'Scheduled task updated')
            : t('schedules.proposal.dismissed', 'Proposal ignored')}
        </span>
        <span {...stylex.props(applied ? styles.receiptTitle : styles.dismissedTitle)}>
          {applied ? (patch.title ?? meta.title) : meta.title}
        </span>
        {applied ? (
          <Button size="small" variant="ghost" onClick={() => openSchedule(meta.scheduleId)}>
            {t('schedules.proposal.open', 'Open')}
          </Button>
        ) : null}
      </div>
    );
  }

  const definition = document?.definition;
  const machine = definition ? machines.get(definition.machineId as MachineId) : undefined;
  const machineTimeZone = machine?.timeZone ?? getDeviceTimeZone();
  // A deleted schedule keeps its document; only the registry row goes.
  const listed = !registry.ready || registry.rows.some((row) => row.scheduleId === meta.scheduleId);
  const reasons = !ready
    ? []
    : !document || !definition || !listed
      ? [t('schedules.notFound', 'This schedule is unavailable or deleted.')]
      : scheduleContentRevision(document) !== meta.baseActivityId &&
          !document.timeline.some((entry) => entry.id === activityId)
        ? [stale]
        : collectScheduleSaveBlockers(
            {
              disabledReason:
                definition.ownerId === user?.id
                  ? undefined
                  : t('schedules.ownerOnly', 'Only the schedule owner can save changes.'),
              workspaceReady: !!runtime,
              userId: user?.id,
              agent: definition.agent as AgentRunRef,
              agentConfig: agents.find((config) => config.id === definition.agent.agentConfigId),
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
                  isE2eeWorkspace: runtime?.contentMode === 'e2ee',
                }) &&
                machine.ownerUserId !== user?.id
              ),
              project: definition.project ?? null,
              machineLocalProjectIds: new Set(
                [...local.projects.values()]
                  .filter((entry) => entry.machineId === definition.machineId)
                  .map((entry) => entry.project.id as string)
              ),
              destination: definition.destination,
            },
            t
          );
  const proposedRecurrence = patch.rule
    ? scheduleProposalRuleToRecurrence(patch.rule, machineTimeZone)
    : null;
  const rows: [label: string, current: string | undefined, proposed: string][] = [];
  if (patch.title !== undefined)
    rows.push([t('schedules.name', 'Name'), definition?.title ?? meta.title, patch.title]);
  if (patch.rule)
    rows.push([
      t('schedules.trigger.label', 'Trigger'),
      definition && describeTrigger(definition.trigger, t, i18n.language),
      proposedRecurrence
        ? describeRecurrence(proposedRecurrence, t, i18n.language, machineTimeZone)
        : t('schedules.trigger.manual', 'Manual'),
    ]);

  return (
    <div data-settings-surface="" {...stylex.props(settingsCard, styles.proposalCard)}>
      <div {...stylex.props(styles.proposalHeading)}>
        <CalendarClock {...stylex.props(styles.icon)} />
        <span>{t('schedules.editProposal.title', 'Update this scheduled task?')}</span>
        {meta.proposedBy?.name ? (
          <span {...stylex.props(styles.proposedBy)}>
            {t('schedules.proposal.by', 'Proposed by {{name}}', { name: meta.proposedBy.name })}
          </span>
        ) : null}
      </div>
      <p {...stylex.props(styles.proposalTitle)}>{definition?.title ?? meta.title}</p>
      {rows.length ? (
        <dl {...stylex.props(styles.proposalRows)}>
          {rows.map(([label, before, after]) => (
            <div key={label} {...stylex.props(styles.contents)}>
              <dt {...stylex.props(styles.proposalLabel)}>{label}</dt>
              <dd {...stylex.props(styles.proposalValue)}>
                {before && before !== after ? (
                  <del {...stylex.props(styles.was)}>{before}</del>
                ) : null}
                <ins {...stylex.props(styles.now)}>{after}</ins>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {patch.prompt === undefined ? null : (
        <div
          role="group"
          aria-label={t('schedules.prompt', 'What should the Agent do?')}
          {...stylex.props(styles.promptPreview)}
        >
          {diff ? (
            diff.map((line, index) => {
              const Line = line.kind === 'add' ? 'ins' : line.kind === 'del' ? 'del' : 'div';
              return (
                <Line
                  key={index}
                  {...stylex.props(styles.diffLine, line.kind !== 'same' && styles[line.kind])}
                >
                  {line.kind === 'gap' ? '⋯' : line.text || ' '}
                </Line>
              );
            })
          ) : (
            <MarkdownRenderer text={patch.prompt} size="sm" />
          )}
        </div>
      )}
      {reasons.length ? (
        <ul {...stylex.props(styles.reasons)} aria-live="polite">
          {reasons.map((reason) => (
            <li key={reason} {...stylex.props(styles.reason)}>
              {reason}
            </li>
          ))}
        </ul>
      ) : null}
      <div {...stylex.props(styles.actions)}>
        <Button
          size="small"
          variant="ghost"
          disabled={busy || !runtime || notOwner}
          onClick={() => decide('dismissed')}
        >
          {t('schedules.proposal.dismiss', 'Ignore')}
        </Button>
        <Button size="small" variant="secondary" onClick={() => openSchedule(meta.scheduleId)}>
          {t('schedules.proposal.open', 'Open')}
        </Button>
        <Button
          size="small"
          variant="primary"
          disabled={busy || !ready || !runtime || reasons.length > 0}
          onClick={() => decide('applied')}
        >
          {t('schedules.editProposal.apply', 'Apply')}
        </Button>
      </div>
    </div>
  );
}

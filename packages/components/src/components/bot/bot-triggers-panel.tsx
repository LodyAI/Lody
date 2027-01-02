import * as stylex from '@stylexjs/stylex';
import {
  BOT_SWEEP_DEFAULT_INSTRUCTION,
  BOT_TRIGGER_PREFLIGHT_DEFAULT_TIMEOUT_MS,
  BOT_TRIGGER_PREFLIGHT_MAX_TIMEOUT_MS,
  GITHUB_TRIGGER_EVENT_KINDS,
  applyScheduleRecurrence,
  defaultScheduleRecurrence,
  getBotConnectionBoundIdentityCount,
  getDeviceTimeZone,
  getServerNow,
  getSessionRoomId,
  isChannelConnectorManifest,
  isTimedScheduleTrigger,
  maskExternalId,
  resolveGitHubTriggerRepos,
  schedulePolicyTriggerId,
  triggerToRecurrence,
  withScheduleRecurrenceTimeZone,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotId,
  type ConnectorPluginId,
  type ConnectorPluginManifest,
  type ConnectorPluginStatus,
  type BotTriggerAction,
  type BotTriggerDeliveryTarget,
  type BotTriggerDoc,
  type BotTriggerPolicyMode,
  type BotTriggerPreflight,
  type BotTriggerPrimaryChatDelivery,
  type BotTriggerUpsertPayload,
  type GitHubTriggerEventKind,
  type MachineId,
  type ScheduleRecurrence,
  type ScheduleRegistryRow,
  type ScheduleRuntimeRow,
  type SessionBotTriggersResponse,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Switch } from '@lody/ui/switch';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import {
  AlertCircle,
  ArrowLeft,
  Bell,
  Check,
  ChevronRight,
  Cpu,
  KeyRound,
  MessageSquare,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuid } from 'uuid';
import { currentWorkspaceIdAtom } from '@/atoms';
import { allSessionsIncludingArchivedAtom, sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  describeScheduleState,
  describeTrigger,
  scheduleRowTimeZone,
} from '@/components/schedules/schedule-format';
import { ScheduleRecurrenceEditor } from '@/components/schedules/schedule-recurrence-editor';
import { usePoll } from '@/hooks/use-poll';
import { useSchedules } from '@/hooks/use-schedules';
import { useStableNow } from '@/hooks/use-stable-now';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import { useWorkspaceBotById } from '@/hooks/use-workspace-bots-catalog';
import {
  ChannelConnectionDetailView,
  SchemaDrivenChannelConnectForm,
} from './channel-connector-ui';
import {
  connectorStyles,
  getStatusPillToneStyle,
  resolveConnectionStatus,
  resolveManifestText,
  runWithBusy,
  runWithSaving,
  type ConnectorItemStatus,
  type ConnectorItemStatusTone,
} from './bot-connector-shared';
import { BotChannelConversations, listBotChannelConversations } from './bot-channel-conversations';
import { ConnectorBrandLogo } from './connector-brand-logo';
import { useBotRunConfigSummary } from './bot-run-config';
import { shouldPollBotConnection, useBotConnectorDaemonState } from './use-bot-connectors';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { openScheduleRepository } from '@/lib/schedule-repository-client';
import { toast } from '@/lib/toast';

const styles = stylex.create({
  panel: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minWidth: 0,
    backgroundColor: colors.secondaryBackground,
    color: colors.label,
    overflow: 'hidden',
  },
  headerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: 1,
  },
  backBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    color: colors.label,
    cursor: 'pointer',
    flexShrink: 0,
  },
  titleStack: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  titleMain: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  titleSub: {
    fontSize: text.captionSize,
    lineHeight: '1.35',
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  summaryCount: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  addHeaderBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 28,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },

  mountedList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  botModelBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: 7,
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    minWidth: 0,
  },
  botModelBarLeft: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    flex: 1,
  },
  botModelBarValue: {
    color: colors.label,
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  botModelBarHint: {
    fontSize: text.captionSize,
    color: colors.tertiaryLabel,
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  connectorCard: {
    gap: space[2],
    paddingBlock: 11,
    paddingInline: space[3],
  },
  connectorCardPaused: {
    opacity: 0.72,
  },
  connectorTopRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    minWidth: 0,
  },
  connectorIdentity: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 10,
    minWidth: 0,
    flex: 1,
  },
  connectorText: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    minWidth: 0,
    flex: 1,
  },
  connectorTitleRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
  },
  connectorTitle: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  connectorSummary: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  connectorMetaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.captionSize,
    lineHeight: '1.4',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  connectorError: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: text.captionSize,
    lineHeight: '1.4',
    color: colors.destructive,
  },
  connectorFooter: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingTop: space[1.5],
  },
  connectorActions: {
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  policyChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 24,
    paddingInline: space[2],
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    fontWeight: 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },

  emptyBox: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    paddingBlock: space[8],
    paddingInline: space[4],
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    textAlign: 'center',
  },
  emptyIconTile: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 40,
    height: 40,
    borderRadius: radius.large,
    color: colors.secondaryLabel,
  },
  emptyText: {
    margin: 0,
    maxWidth: 280,
    fontSize: text.footnoteSize,
    lineHeight: '1.5',
    color: colors.secondaryLabel,
  },

  catalogList: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
    gap: 10,
  },
  pluginCard: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    padding: space[3],
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    textAlign: 'left',
    cursor: 'pointer',
    transitionProperty: 'border-color, background-color',
    transitionDuration: '140ms',
  },
  pluginCardDisabled: {
    opacity: 0.68,
    cursor: 'default',
  },
  pluginCardTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: space[2],
  },
  logoTile: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 36,
    height: 36,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    flexShrink: 0,
  },
  logoTileSmall: {
    width: 32,
    height: 32,
  },
  pluginCardBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    width: '100%',
  },
  pluginCardTitleRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: space[2],
  },
  pluginCardTitle: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  pluginCardDesc: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },

  manualTargetRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  manualTargetInput: {
    flex: 1,
    minWidth: 0,
  },
  templateChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    paddingBlock: space[1],
    paddingInline: space[2],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    cursor: 'pointer',
  },
  inlineSwitchRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: 9,
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  modeGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
    gap: space[2],
  },
  modeCard: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 5,
    padding: 10,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    textAlign: 'left',
    cursor: 'pointer',
  },
  modeCardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    gap: space[2],
  },
  modeCardTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
  },
  modeCardDesc: {
    fontSize: text.captionSize,
    lineHeight: '1.45',
    color: colors.secondaryLabel,
  },
  recurrenceBox: {
    padding: 10,
  },
  preflightAddBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    width: '100%',
    height: 34,
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.separator,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    fontWeight: 500,
    cursor: 'pointer',
  },
  preflightCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
  },
  preflightHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
  },
  preflightTitleGroup: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
  },
  preflightHeaderRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
  },
  preflightRuntimeSeg: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    padding: 2,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
  },
  preflightRuntimeBtn: {
    height: 22,
    paddingInline: 8,
    borderRadius: radius.small,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontSize: text.captionSize,
    fontWeight: 500,
    cursor: 'pointer',
  },
  preflightRuntimeBtnActive: {
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
    fontWeight: 600,
  },
  preflightRemoveBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    borderRadius: radius.small,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  preflightScriptInput: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: text.captionSize,
    lineHeight: '1.45',
  },
  preflightMetaRow: {
    display: 'flex',
    alignItems: 'flex-end',
    gap: space[2],
    flexWrap: 'wrap',
  },
  preflightTimeoutField: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    width: 112,
    flexShrink: 0,
  },
  preflightCwdField: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    flex: 1,
    minWidth: 160,
  },
  preflightError: {
    margin: 0,
    fontSize: text.captionSize,
    color: colors.destructive,
  },
});

type PanelView =
  | { kind: 'list' }
  | { kind: 'catalog' }
  | { kind: 'plugin'; pluginId: ConnectorPluginId; editDoc?: BotTriggerDoc }
  | {
      kind: 'connection_connect';
      pluginId: ConnectorPluginId;
      existingConnection?: BotConnectionDoc;
    }
  | { kind: 'connection_detail'; connectionId: string };

type RoleOption = {
  readonly id: string;
  readonly name: string;
};

interface ConnectorPluginFormProps {
  readonly editDoc?: BotTriggerDoc;
  readonly pluginStatus?: ConnectorPluginStatus;
  readonly roles: readonly RoleOption[];
  readonly connections: readonly BotConnectionDoc[];
  readonly knownGroups: readonly BotConnectionGroupSummary[];
  readonly machineTimeZone: string;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onDispatchTriggerAction: (
    action: BotTriggerAction
  ) => Promise<SessionBotTriggersResponse | null>;
  readonly onSaved: () => void;
  readonly onCancel: () => void;
}

interface ConnectorPluginUiDefinition {
  readonly newTitleKey: string;
  readonly defaultNewTitle: string;
  readonly editTitleKey: string;
  readonly defaultEditTitle: string;
  readonly Form: ComponentType<ConnectorPluginFormProps>;
}

function AllowedRolesField({
  policyMode,
  roles,
  selectedIds,
  onChange,
}: {
  policyMode: BotTriggerPolicyMode;
  roles: readonly RoleOption[];
  selectedIds: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const { t } = useTranslation();
  if (policyMode !== 'auto_delegate' || roles.length === 0) return null;
  return (
    <div {...stylex.props(connectorStyles.fieldBlock)}>
      <span {...stylex.props(connectorStyles.fieldLabel)}>
        {t(
          'bot.triggers.policy.allowedRolesLabel',
          'Restrict Auto-Delegated Agent Roles (Optional)'
        )}
      </span>
      <div {...stylex.props(connectorStyles.chipRow)}>
        {roles.map((role) => {
          const selected = selectedIds.includes(role.id);
          return (
            <button
              key={role.id}
              type="button"
              onClick={() =>
                onChange(
                  selected ? selectedIds.filter((id) => id !== role.id) : [...selectedIds, role.id]
                )
              }
              {...stylex.props(
                connectorStyles.selectChip,
                selected && connectorStyles.selectChipActive
              )}
            >
              {selected ? <Check size={12} /> : null}
              {role.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function isSameDeliveryTarget(a: BotTriggerDeliveryTarget, b: BotTriggerDeliveryTarget): boolean {
  if (a.kind !== b.kind || a.connectionId !== b.connectionId) return false;
  if (a.kind === 'connection_chat' && b.kind === 'connection_chat') {
    return a.chatId === b.chatId;
  }
  return true;
}

function DeliveryTargetsField({
  connections,
  knownGroups,
  selectedTargets,
  onChange,
  primaryChatDelivery,
  onChangePrimaryChatDelivery,
}: {
  connections: readonly BotConnectionDoc[];
  knownGroups: readonly BotConnectionGroupSummary[];
  selectedTargets: readonly BotTriggerDeliveryTarget[];
  onChange: (next: BotTriggerDeliveryTarget[]) => void;
  primaryChatDelivery: BotTriggerPrimaryChatDelivery;
  onChangePrimaryChatDelivery: (next: BotTriggerPrimaryChatDelivery) => void;
}) {
  const { t } = useTranslation();
  const [manualChatId, setManualChatId] = useState('');
  const [selectedConnId, setSelectedConnId] = useState(() => connections[0]?.id ?? '');

  useEffect(() => {
    if (!connections.some((c) => c.id === selectedConnId)) {
      setSelectedConnId(connections[0]?.id ?? '');
    }
  }, [connections, selectedConnId]);

  if (connections.length === 0 && selectedTargets.length === 0) return null;

  const toggleTarget = (candidate: BotTriggerDeliveryTarget) => {
    const exists = selectedTargets.some((item) => isSameDeliveryTarget(item, candidate));
    if (exists) {
      onChange(selectedTargets.filter((item) => !isSameDeliveryTarget(item, candidate)));
      return;
    }
    if (selectedTargets.length >= 8) return;
    onChange([...selectedTargets, candidate]);
  };

  const handleAddManualChat = () => {
    const cleanId = manualChatId.trim();
    const connId = selectedConnId || connections[0]?.id;
    if (!cleanId || !connId) return;
    const candidate: BotTriggerDeliveryTarget = {
      kind: 'connection_chat',
      connectionId: connId,
      chatId: cleanId,
    };
    if (!selectedTargets.some((item) => isSameDeliveryTarget(item, candidate))) {
      if (selectedTargets.length < 8) {
        onChange([...selectedTargets, candidate]);
      }
    }
    setManualChatId('');
  };

  const showConnPrefix = connections.length > 1;
  const knownChatKeys = new Set(knownGroups.map((g) => `${g.connectionId}:${g.chatId}`));
  const extraSelectedChats = selectedTargets.filter(
    (target): target is Extract<BotTriggerDeliveryTarget, { kind: 'connection_chat' }> =>
      target.kind === 'connection_chat' &&
      !knownChatKeys.has(`${target.connectionId}:${target.chatId}`)
  );

  return (
    <div {...stylex.props(connectorStyles.fieldBlock)}>
      <span {...stylex.props(connectorStyles.fieldLabel)}>
        {t('bot.triggers.delivery.label', 'Send Summary To (Optional)')}
      </span>
      <span {...stylex.props(connectorStyles.fieldHint)}>
        {t(
          'bot.triggers.delivery.hint',
          'Deliver the trigger summary directly to connected IM groups or your DM. When selected, Lody skips the main chat unless delivery fails (configurable below).'
        )}
      </span>
      <div {...stylex.props(connectorStyles.chipRow)}>
        {connections.map((conn) => {
          const dmTarget: BotTriggerDeliveryTarget = {
            kind: 'connection_owner_dm',
            connectionId: conn.id,
          };
          const dmSelected = selectedTargets.some((item) => isSameDeliveryTarget(item, dmTarget));
          const connGroups = knownGroups.filter((g) => g.connectionId === conn.id);
          return (
            <span key={conn.id} style={{ display: 'contents' }}>
              <button
                type="button"
                onClick={() => toggleTarget(dmTarget)}
                {...stylex.props(
                  connectorStyles.selectChip,
                  dmSelected && connectorStyles.selectChipActive
                )}
              >
                {dmSelected ? <Check size={12} /> : <MessageSquare size={12} />}
                {`${conn.title} · ${t('bot.triggers.delivery.ownerDm', 'Owner DM')}`}
              </button>
              {connGroups.map((group) => {
                const groupTarget: BotTriggerDeliveryTarget = {
                  kind: 'connection_chat',
                  connectionId: conn.id,
                  chatId: group.chatId,
                  ...(group.title ? { label: group.title } : {}),
                };
                const selected = selectedTargets.some((item) =>
                  isSameDeliveryTarget(item, groupTarget)
                );
                const groupLabel = group.title?.trim() || maskExternalId(group.chatId);
                return (
                  <button
                    key={`${conn.id}:${group.chatId}`}
                    type="button"
                    onClick={() => toggleTarget(groupTarget)}
                    {...stylex.props(
                      connectorStyles.selectChip,
                      selected && connectorStyles.selectChipActive
                    )}
                  >
                    {selected ? <Check size={12} /> : <MessageSquare size={12} />}
                    {showConnPrefix ? `${conn.title} · ${groupLabel}` : groupLabel}
                  </button>
                );
              })}
            </span>
          );
        })}
        {extraSelectedChats.map((target) => (
          <button
            key={`extra:${target.connectionId}:${target.chatId}`}
            type="button"
            onClick={() => toggleTarget(target)}
            {...stylex.props(connectorStyles.selectChip, connectorStyles.selectChipActive)}
          >
            <Check size={12} />
            {target.label?.trim() || maskExternalId(target.chatId)}
          </button>
        ))}
      </div>
      {connections.length > 0 ? (
        <div {...stylex.props(styles.manualTargetRow)}>
          <div {...stylex.props(styles.manualTargetInput)}>
            <Input
              value={manualChatId}
              onChange={(event) => setManualChatId(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleAddManualChat();
                }
              }}
              placeholder={t(
                'bot.triggers.delivery.manualChatPlaceholder',
                'Or paste channel / group ID'
              )}
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            size="small"
            disabled={!manualChatId.trim()}
            onClick={handleAddManualChat}
          >
            <Plus size={13} />
            {t('bot.triggers.delivery.add', 'Add')}
          </Button>
        </div>
      ) : null}
      {selectedTargets.length > 0 ? (
        <div {...stylex.props(connectorStyles.fieldBlock)}>
          <span {...stylex.props(connectorStyles.fieldLabel)}>
            {t('bot.triggers.delivery.primaryChatLabel', 'Bot main chat')}
          </span>
          <div {...stylex.props(connectorStyles.chipRow)}>
            {(
              [
                {
                  value: 'fallback_on_failure',
                  label: t('bot.triggers.delivery.primaryChat.fallback', 'Only if delivery fails'),
                },
                {
                  value: 'always',
                  label: t('bot.triggers.delivery.primaryChat.always', 'Also post here'),
                },
                {
                  value: 'never',
                  label: t('bot.triggers.delivery.primaryChat.never', 'Never'),
                },
              ] as const
            ).map((option) => {
              const active = primaryChatDelivery === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChangePrimaryChatDelivery(option.value)}
                  {...stylex.props(
                    connectorStyles.selectChip,
                    active && connectorStyles.selectChipActive
                  )}
                >
                  {active ? <Check size={12} /> : null}
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PermissionModeCards({
  selected,
  onSelect,
}: {
  selected: BotTriggerPolicyMode;
  onSelect: (next: BotTriggerPolicyMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(connectorStyles.fieldBlock)}>
      <span {...stylex.props(connectorStyles.fieldLabel)}>
        {t('bot.triggers.policy.label', 'Execution & Delegation Policy')}
      </span>
      <div {...stylex.props(styles.modeGrid)}>
        <button
          type="button"
          onClick={() => onSelect('summarize_and_notify')}
          {...stylex.props(
            styles.modeCard,
            connectorStyles.hoverSubtleFill,
            selected === 'summarize_and_notify' && connectorStyles.accentSelected
          )}
        >
          <div {...stylex.props(styles.modeCardHeader)}>
            <span {...stylex.props(styles.modeCardTitle)}>
              <Bell size={14} />
              {t('bot.triggers.policy.notifyTitle', 'Summarize & Notify Only')}
            </span>
            {selected === 'summarize_and_notify' ? <Check size={14} /> : null}
          </div>
          <span {...stylex.props(styles.modeCardDesc)}>
            {t(
              'bot.triggers.policy.notifyDesc',
              'Default. Your assistant summarizes the update without automatically creating child conversations; offers a 1-click card when action is needed.'
            )}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onSelect('auto_delegate')}
          {...stylex.props(
            styles.modeCard,
            connectorStyles.hoverSubtleFill,
            selected === 'auto_delegate' && connectorStyles.accentSelected
          )}
        >
          <div {...stylex.props(styles.modeCardHeader)}>
            <span {...stylex.props(styles.modeCardTitle)}>
              <Sparkles size={14} />
              {t('bot.triggers.policy.delegateTitle', 'Allow Auto-Creating Child Tasks')}
            </span>
            {selected === 'auto_delegate' ? <Check size={14} /> : null}
          </div>
          <span {...stylex.props(styles.modeCardDesc)}>
            {t(
              'bot.triggers.policy.delegateDesc',
              'Allows your assistant to automatically spawn child conversations (up to 2 per wake) when your instruction criteria are met.'
            )}
          </span>
        </button>
      </div>
    </div>
  );
}

interface InstructionTemplate {
  readonly id: string;
  readonly label: string;
  readonly text: string;
}

const PREFLIGHT_RUNTIMES: readonly BotTriggerPreflight['runtime'][] = ['bash', 'node', 'python3'];

function PreflightCheckField({
  enabled,
  runtime,
  script,
  timeoutSec,
  cwd,
  error,
  onEnable,
  onRemove,
  onRuntimeChange,
  onScriptChange,
  onTimeoutSecChange,
  onCwdChange,
}: {
  enabled: boolean;
  runtime: BotTriggerPreflight['runtime'];
  script: string;
  timeoutSec: string;
  cwd: string;
  error: string | null;
  onEnable: () => void;
  onRemove: () => void;
  onRuntimeChange: (next: BotTriggerPreflight['runtime']) => void;
  onScriptChange: (next: string) => void;
  onTimeoutSecChange: (next: string) => void;
  onCwdChange: (next: string) => void;
}) {
  const { t } = useTranslation();

  if (!enabled) {
    return (
      <button
        type="button"
        onClick={onEnable}
        data-trigger-preflight-add=""
        {...stylex.props(styles.preflightAddBtn, connectorStyles.subtleInteractive)}
      >
        <Terminal size={13} aria-hidden="true" />
        <span>{t('bot.triggers.preflight.add', 'Add a preflight check')}</span>
      </button>
    );
  }

  const runtimeLabel = (kind: BotTriggerPreflight['runtime']): string => {
    switch (kind) {
      case 'bash':
        return 'Bash';
      case 'node':
        return 'Node';
      case 'python3':
        return 'Python';
    }
  };

  const scriptPlaceholder =
    runtime === 'node'
      ? "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.LODY_OUTPUT_FILE, JSON.stringify({ run: false }));"
      : runtime === 'python3'
        ? 'import json, os\nopen(os.environ["LODY_OUTPUT_FILE"], "w").write(json.dumps({"run": False}))'
        : 'echo \'{"run": false}\' > "$LODY_OUTPUT_FILE"';

  return (
    <div
      data-trigger-preflight-card=""
      {...stylex.props(connectorStyles.sectionCard, styles.preflightCard)}
    >
      <div {...stylex.props(styles.preflightHeader)}>
        <span {...stylex.props(styles.preflightTitleGroup)}>
          <Terminal size={13} aria-hidden="true" />
          <span>{t('bot.triggers.preflight.title', 'Preflight check')}</span>
        </span>
        <div {...stylex.props(styles.preflightHeaderRight)}>
          <div
            role="radiogroup"
            aria-label={t('bot.triggers.preflight.runtime', 'Runtime')}
            {...stylex.props(styles.preflightRuntimeSeg)}
          >
            {PREFLIGHT_RUNTIMES.map((kind) => {
              const active = runtime === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onRuntimeChange(kind)}
                  {...stylex.props(
                    styles.preflightRuntimeBtn,
                    active && styles.preflightRuntimeBtnActive
                  )}
                >
                  {runtimeLabel(kind)}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={onRemove}
            aria-label={t('bot.triggers.preflight.remove', 'Remove step')}
            title={t('bot.triggers.preflight.remove', 'Remove step')}
            data-trigger-preflight-remove=""
            {...stylex.props(styles.preflightRemoveBtn, connectorStyles.subtleInteractive)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div {...stylex.props(connectorStyles.fieldBlock)}>
        <span {...stylex.props(connectorStyles.fieldLabel)}>
          {t('bot.triggers.preflight.scriptLabel', 'Script')}
        </span>
        <Textarea
          rows={4}
          value={script}
          onChange={(event) => onScriptChange(event.target.value)}
          placeholder={scriptPlaceholder}
          aria-invalid={error ? true : undefined}
          data-trigger-preflight-script=""
          {...stylex.props(styles.preflightScriptInput)}
        />
        {error ? (
          <p role="alert" {...stylex.props(styles.preflightError)}>
            {error}
          </p>
        ) : null}
      </div>

      <div {...stylex.props(styles.preflightMetaRow)}>
        <div {...stylex.props(styles.preflightTimeoutField)}>
          <span {...stylex.props(connectorStyles.fieldLabel)}>
            {t('bot.triggers.preflight.timeout', 'Timeout (s)')}
          </span>
          <Input
            type="number"
            min={1}
            max={Math.floor(BOT_TRIGGER_PREFLIGHT_MAX_TIMEOUT_MS / 1000)}
            value={timeoutSec}
            onChange={(event) => onTimeoutSecChange(event.target.value)}
          />
        </div>
        <div {...stylex.props(styles.preflightCwdField)}>
          <span {...stylex.props(connectorStyles.fieldLabel)}>
            {t('bot.triggers.preflight.cwd', 'Working directory')}
          </span>
          <Input
            value={cwd}
            onChange={(event) => onCwdChange(event.target.value)}
            placeholder="/path/to/repo"
          />
        </div>
      </div>
    </div>
  );
}

function ConnectorTriggerFormShell({
  editDoc,
  roles,
  connections,
  knownGroups,
  saving,
  onSavingChange,
  onDispatchTriggerAction,
  onSaved,
  onCancel,
  titlePlaceholder,
  defaultInstruction,
  instructionTemplates,
  presetOverride,
  beforeTitle,
  afterTitle,
  onBuildUpsert,
}: {
  editDoc?: BotTriggerDoc;
  roles: readonly RoleOption[];
  connections: readonly BotConnectionDoc[];
  knownGroups: readonly BotConnectionGroupSummary[];
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onDispatchTriggerAction: (action: BotTriggerAction) => Promise<SessionBotTriggersResponse | null>;
  onSaved: () => void;
  onCancel: () => void;
  titlePlaceholder: string;
  defaultInstruction: string;
  instructionTemplates?: readonly InstructionTemplate[];
  presetOverride?: { readonly rev: number; readonly title: string; readonly instruction: string };
  beforeTitle?: ReactNode;
  afterTitle?: ReactNode;
  onBuildUpsert: (
    trimmedTitle: string
  ) => { title: string; config: BotTriggerUpsertPayload['config'] } | null;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(() => editDoc?.title ?? '');
  const [instruction, setInstruction] = useState(() =>
    editDoc ? editDoc.instruction : defaultInstruction
  );
  const [policyMode, setPolicyMode] = useState<BotTriggerPolicyMode>(
    () => editDoc?.policyMode ?? 'summarize_and_notify'
  );
  const [allowedRoles, setAllowedRoles] = useState<string[]>(() =>
    editDoc?.allowedRoleIds ? [...editDoc.allowedRoleIds] : []
  );
  const [deliveryTargets, setDeliveryTargets] = useState<BotTriggerDeliveryTarget[]>(() =>
    editDoc?.deliveryTargets ? [...editDoc.deliveryTargets] : []
  );
  const [primaryChatDelivery, setPrimaryChatDelivery] = useState<BotTriggerPrimaryChatDelivery>(
    () => editDoc?.primaryChatDelivery ?? 'fallback_on_failure'
  );
  const [preflightEnabled, setPreflightEnabled] = useState(() => Boolean(editDoc?.preflight));
  const [preflightRuntime, setPreflightRuntime] = useState<BotTriggerPreflight['runtime']>(
    () => editDoc?.preflight?.runtime ?? 'bash'
  );
  const [preflightScript, setPreflightScript] = useState(() => editDoc?.preflight?.script ?? '');
  const [preflightTimeoutSec, setPreflightTimeoutSec] = useState(() =>
    String(
      Math.max(
        1,
        Math.round(
          (editDoc?.preflight?.timeoutMs ?? BOT_TRIGGER_PREFLIGHT_DEFAULT_TIMEOUT_MS) / 1000
        )
      )
    )
  );
  const [preflightCwd, setPreflightCwd] = useState(() => editDoc?.preflight?.cwd ?? '');
  const [preflightError, setPreflightError] = useState<string | null>(null);

  useEffect(() => {
    if (!presetOverride) return;
    setTitle(presetOverride.title);
    setInstruction(presetOverride.instruction);
  }, [presetOverride]);

  const handleSave = async () => {
    const cleanInstruction = instruction.trim();
    if (!cleanInstruction) {
      toast.error(t('bot.triggers.requireInstruction', 'Describe what the assistant should do.'));
      return;
    }
    let preflight: BotTriggerPreflight | undefined;
    if (preflightEnabled) {
      const cleanScript = preflightScript.trim();
      const parsedSec = Number(preflightTimeoutSec);
      const maxSec = Math.floor(BOT_TRIGGER_PREFLIGHT_MAX_TIMEOUT_MS / 1000);
      if (!cleanScript) {
        const msg = t('bot.triggers.preflight.invalid', 'Fix the preflight check before saving.');
        setPreflightError(msg);
        toast.error(msg);
        return;
      }
      const boundedSec =
        Number.isFinite(parsedSec) && parsedSec >= 1
          ? Math.min(maxSec, Math.floor(parsedSec))
          : Math.round(BOT_TRIGGER_PREFLIGHT_DEFAULT_TIMEOUT_MS / 1000);
      const cleanCwd = preflightCwd.trim();
      preflight = {
        kind: 'script',
        runtime: preflightRuntime,
        script: cleanScript,
        timeoutMs: boundedSec * 1000,
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
      };
    }
    setPreflightError(null);
    const built = onBuildUpsert(title.trim());
    if (!built) return;

    await runWithSaving(onSavingChange, async () => {
      const reply = await onDispatchTriggerAction({
        kind: 'upsert',
        payload: {
          ...(editDoc ? { triggerId: editDoc.id } : {}),
          title: built.title,
          enabled: editDoc ? editDoc.enabled : true,
          config: built.config,
          instruction: cleanInstruction,
          policy: {
            mode: policyMode,
            ...(policyMode === 'auto_delegate' && allowedRoles.length > 0
              ? { allowedRoleIds: allowedRoles }
              : {}),
            maxChildrenPerRun: 2,
            ...(deliveryTargets.length > 0 ? { deliveryTargets, primaryChatDelivery } : {}),
            ...(preflight ? { preflight } : {}),
          },
        },
      });
      if (reply) {
        toast.success(
          editDoc
            ? t('common.saved', 'Saved')
            : t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', {
                title: built.title,
              })
        );
        onSaved();
      }
    });
  };

  return (
    <>
      <div {...stylex.props(connectorStyles.bodyScroll)}>
        <div {...stylex.props(connectorStyles.formStack)}>
          {beforeTitle}

          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>
              {t('bot.triggers.titleLabel', 'Connector Name (Optional)')}
            </span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={titlePlaceholder}
            />
          </div>

          {afterTitle}

          <PreflightCheckField
            enabled={preflightEnabled}
            runtime={preflightRuntime}
            script={preflightScript}
            timeoutSec={preflightTimeoutSec}
            cwd={preflightCwd}
            error={preflightError}
            onEnable={() => {
              setPreflightEnabled(true);
              setPreflightError(null);
            }}
            onRemove={() => {
              setPreflightEnabled(false);
              setPreflightError(null);
            }}
            onRuntimeChange={setPreflightRuntime}
            onScriptChange={(next) => {
              setPreflightScript(next);
              if (preflightError && next.trim()) setPreflightError(null);
            }}
            onTimeoutSecChange={setPreflightTimeoutSec}
            onCwdChange={setPreflightCwd}
          />

          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>
              {t('bot.triggers.instructionLabel', 'Assistant Instruction')}
            </span>
            {instructionTemplates && instructionTemplates.length > 0 ? (
              <div {...stylex.props(connectorStyles.chipRow)}>
                {instructionTemplates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => setInstruction(tpl.text)}
                    {...stylex.props(styles.templateChip, connectorStyles.subtleInteractive)}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            ) : null}
            <Textarea
              rows={3}
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
            />
          </div>

          <PermissionModeCards selected={policyMode} onSelect={setPolicyMode} />

          <AllowedRolesField
            policyMode={policyMode}
            roles={roles}
            selectedIds={allowedRoles}
            onChange={setAllowedRoles}
          />

          <DeliveryTargetsField
            connections={connections}
            knownGroups={knownGroups}
            selectedTargets={deliveryTargets}
            onChange={setDeliveryTargets}
            primaryChatDelivery={primaryChatDelivery}
            onChangePrimaryChatDelivery={setPrimaryChatDelivery}
          />
        </div>
      </div>

      <div {...stylex.props(connectorStyles.footerBar)}>
        <Button variant="ghost" onClick={onCancel} disabled={saving}>
          {t('common.cancel', 'Cancel')}
        </Button>
        <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
          {saving
            ? t('common.saving', 'Saving…')
            : t('bot.triggers.saveAndEnable', 'Save & Enable')}
        </Button>
      </div>
    </>
  );
}

function StatusPill({ status, testAttr }: { status: ConnectorItemStatus; testAttr?: boolean }) {
  return (
    <span
      {...(testAttr ? { 'data-connector-status-pill': '' } : undefined)}
      {...stylex.props(connectorStyles.statusPill, getStatusPillToneStyle(status.tone))}
    >
      <span {...stylex.props(connectorStyles.statusDot)} aria-hidden="true" />
      {status.label}
    </span>
  );
}

function MountedConnectorCard({
  testId,
  pluginId,
  title,
  status,
  summary,
  meta,
  enabled,
  busy,
  onToggle,
  footerLeft,
  footerActions,
}: {
  testId: string;
  pluginId: ConnectorPluginId;
  title: string;
  status: ConnectorItemStatus;
  summary: string;
  meta?: string;
  enabled: boolean;
  busy: boolean;
  onToggle: (checked: boolean) => void;
  footerLeft: ReactNode;
  footerActions: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      {...stylex.props(
        connectorStyles.sectionCard,
        styles.connectorCard,
        !enabled && styles.connectorCardPaused
      )}
    >
      <div {...stylex.props(styles.connectorTopRow)}>
        <div {...stylex.props(styles.connectorIdentity)}>
          <span
            {...stylex.props(styles.logoTile, connectorStyles.subtleFill, styles.logoTileSmall)}
          >
            <ConnectorBrandLogo pluginId={pluginId} size={17} />
          </span>
          <div {...stylex.props(styles.connectorText)}>
            <div {...stylex.props(styles.connectorTitleRow)}>
              <span {...stylex.props(styles.connectorTitle)}>{title}</span>
              <StatusPill status={status} testAttr />
            </div>
            <span {...stylex.props(styles.connectorSummary)}>{summary}</span>
            {meta ? (
              <div {...stylex.props(styles.connectorMetaRow)}>
                <span>{meta}</span>
              </div>
            ) : null}
            {status.detail ? (
              <span {...stylex.props(styles.connectorError)}>
                <AlertCircle size={11} />
                {status.detail}
              </span>
            ) : null}
          </div>
        </div>

        <Switch checked={enabled} disabled={busy} onCheckedChange={onToggle} aria-label={title} />
      </div>

      <div {...stylex.props(styles.connectorFooter, connectorStyles.separatorSoftTop)}>
        {footerLeft}
        <div {...stylex.props(styles.connectorActions)}>{footerActions}</div>
      </div>
    </div>
  );
}

function GitHubConnectorForm(props: ConnectorPluginFormProps) {
  const { editDoc, pluginStatus } = props;
  const { t } = useTranslation();
  const parsed = editDoc?.config ?? null;
  const suggestedRepos = pluginStatus?.hints?.suggestedRepos ?? [];

  const [selectedRepos, setSelectedRepos] = useState<string[]>(() =>
    parsed?.pluginId === 'github'
      ? resolveGitHubTriggerRepos(parsed)
      : suggestedRepos[0]
        ? [suggestedRepos[0]]
        : []
  );
  const [repoInput, setRepoInput] = useState('');
  const [events, setEvents] = useState<GitHubTriggerEventKind[]>(() =>
    parsed?.pluginId === 'github' ? [...parsed.events] : ['issue.opened']
  );
  const [labelsInput, setLabelsInput] = useState(() =>
    parsed?.pluginId === 'github' && parsed.labels ? parsed.labels.join(', ') : ''
  );
  const [excludeBots, setExcludeBots] = useState(() =>
    parsed?.pluginId === 'github' ? parsed.excludeBots : true
  );

  const eventLabels: Record<GitHubTriggerEventKind, string> = {
    'issue.opened': t('bot.triggers.github.events.issueOpened', 'New Issue'),
    'issue.commented': t('bot.triggers.github.events.issueCommented', 'Issue Comment'),
    'pr.opened': t('bot.triggers.github.events.prOpened', 'New Pull Request'),
    'pr.review_requested': t('bot.triggers.github.events.prReviewRequested', 'Review Requested'),
    'workflow_run.failed': t('bot.triggers.github.events.workflowFailed', 'CI Failed'),
    'release.published': t('bot.triggers.github.events.releasePublished', 'Release Published'),
  };

  const toggleEvent = (eventKind: GitHubTriggerEventKind) => {
    setEvents((prev) =>
      prev.includes(eventKind)
        ? prev.length > 1
          ? prev.filter((item) => item !== eventKind)
          : prev
        : [...prev, eventKind]
    );
  };

  const isValidRepoFullName = (value: string) =>
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.trim());

  const parseRepoTokens = (raw: string) =>
    raw
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);

  const toggleRepo = (candidate: string) => {
    const lower = candidate.toLowerCase();
    setSelectedRepos((prev) => {
      if (prev.some((entry) => entry.toLowerCase() === lower)) {
        return prev.filter((entry) => entry.toLowerCase() !== lower);
      }
      if (prev.length >= 16) return prev;
      return [...prev, candidate];
    });
  };

  const handleAddReposFromInput = () => {
    const tokens = parseRepoTokens(repoInput);
    if (tokens.length === 0) return;
    const invalid = tokens.find((token) => !isValidRepoFullName(token));
    if (invalid) {
      toast.error(t('bot.triggers.github.invalidRepo', 'Enter a repository in owner/repo format.'));
      return;
    }
    setSelectedRepos((prev) => {
      const seen = new Set(prev.map((entry) => entry.toLowerCase()));
      const next = [...prev];
      for (const token of tokens) {
        const key = token.toLowerCase();
        if (seen.has(key) || next.length >= 16) continue;
        seen.add(key);
        next.push(token);
      }
      return next;
    });
    setRepoInput('');
  };

  const handleBuildUpsert = (trimmedTitle: string) => {
    const pendingTokens = parseRepoTokens(repoInput);
    const invalidPending = pendingTokens.find((token) => !isValidRepoFullName(token));
    if (invalidPending) {
      toast.error(t('bot.triggers.github.invalidRepo', 'Enter a repository in owner/repo format.'));
      return null;
    }
    const seen = new Set<string>();
    const resolvedRepos: string[] = [];
    for (const candidate of [...selectedRepos, ...pendingTokens]) {
      const clean = candidate.trim();
      const key = clean.toLowerCase();
      if (!clean || seen.has(key) || resolvedRepos.length >= 16) continue;
      seen.add(key);
      resolvedRepos.push(clean);
    }
    if (resolvedRepos.length === 0) {
      toast.error(t('bot.triggers.github.invalidRepo', 'Enter a repository in owner/repo format.'));
      return null;
    }
    const labels = labelsInput
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const repoTitleSummary =
      resolvedRepos.length <= 2
        ? resolvedRepos.join(', ')
        : `${resolvedRepos[0]} +${resolvedRepos.length - 1}`;
    return {
      title:
        trimmedTitle || `${t('bot.triggers.plugins.github.title', 'GitHub')} · ${repoTitleSummary}`,
      config: {
        pluginId: 'github' as const,
        repoFullNames: resolvedRepos,
        events,
        ...(labels.length > 0 ? { labels } : {}),
        excludeBots,
        pollIntervalSec: 60,
      },
    };
  };

  const suggestedRepoKeys = useMemo(
    () => new Set(suggestedRepos.map((candidate) => candidate.toLowerCase())),
    [suggestedRepos]
  );
  const customSelectedRepos = useMemo(
    () => selectedRepos.filter((entry) => !suggestedRepoKeys.has(entry.toLowerCase())),
    [selectedRepos, suggestedRepoKeys]
  );

  const instructionTemplates: InstructionTemplate[] = [
    {
      id: 'issue',
      label: t('bot.triggers.github.tplChipIssue', 'Summarize new Issues'),
      text: t(
        'bot.triggers.github.tplSummarizeIssue',
        'Summarize each new Issue concisely (problem, impact area, urgency) and ask if I want to spin up a child conversation.'
      ),
    },
    {
      id: 'ci',
      label: t('bot.triggers.github.tplChipCi', 'Triage CI failures'),
      text: t(
        'bot.triggers.github.tplCiFail',
        'When CI fails, summarize the failing workflow and likely cause, and offer a one-click action to investigate.'
      ),
    },
    {
      id: 'pr',
      label: t('bot.triggers.github.tplChipPr', 'Summarize PR reviews'),
      text: t(
        'bot.triggers.github.tplPrReview',
        'Summarize newly opened or review-requested Pull Requests with key changes and risk areas.'
      ),
    },
  ];

  return (
    <ConnectorTriggerFormShell
      {...props}
      titlePlaceholder={
        selectedRepos.length === 1
          ? `GitHub · ${selectedRepos[0]}`
          : selectedRepos.length > 1
            ? `GitHub · ${selectedRepos[0]} +${selectedRepos.length - 1}`
            : 'GitHub Issue Monitor'
      }
      defaultInstruction={t(
        'bot.triggers.github.defaultInstruction',
        'When new matching GitHub activity arrives, summarize the key points, impact, and suggested next step for me.'
      )}
      instructionTemplates={instructionTemplates}
      onBuildUpsert={handleBuildUpsert}
      beforeTitle={
        <>
          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>
              {t('bot.triggers.github.reposLabel', 'GitHub Repositories')}
            </span>
            <span {...stylex.props(connectorStyles.fieldHint)}>
              {t(
                'bot.triggers.github.reposHint',
                'Select one or more repositories to watch with the same instruction and forwarding targets.'
              )}
            </span>
            {suggestedRepos.length > 0 || customSelectedRepos.length > 0 ? (
              <div {...stylex.props(connectorStyles.chipRow)}>
                {suggestedRepos.map((candidate) => {
                  const active = selectedRepos.some(
                    (entry) => entry.toLowerCase() === candidate.toLowerCase()
                  );
                  return (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => toggleRepo(candidate)}
                      {...stylex.props(
                        connectorStyles.selectChip,
                        active && connectorStyles.selectChipActive
                      )}
                    >
                      {active ? <Check size={12} /> : null}
                      {candidate}
                    </button>
                  );
                })}
                {customSelectedRepos.map((candidate) => (
                  <button
                    key={`custom:${candidate}`}
                    type="button"
                    onClick={() => toggleRepo(candidate)}
                    {...stylex.props(connectorStyles.selectChip, connectorStyles.selectChipActive)}
                  >
                    <Check size={12} />
                    {candidate}
                  </button>
                ))}
              </div>
            ) : null}
            <div {...stylex.props(styles.manualTargetRow)}>
              <div {...stylex.props(styles.manualTargetInput)}>
                <Input
                  value={repoInput}
                  onChange={(event) => setRepoInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      handleAddReposFromInput();
                    }
                  }}
                  placeholder={t(
                    'bot.triggers.github.reposPlaceholder',
                    'owner/repo (press Enter to add multiple)'
                  )}
                />
              </div>
              <Button
                type="button"
                variant="secondary"
                size="small"
                disabled={!repoInput.trim()}
                onClick={handleAddReposFromInput}
              >
                <Plus size={13} />
                {t('bot.triggers.delivery.add', 'Add')}
              </Button>
            </div>
          </div>

          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>
              {t('bot.triggers.github.eventsLabel', 'Events to Monitor')}
            </span>
            <div {...stylex.props(connectorStyles.chipRow)}>
              {GITHUB_TRIGGER_EVENT_KINDS.map((kind) => {
                const activeEvent = events.includes(kind);
                return (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => toggleEvent(kind)}
                    {...stylex.props(
                      connectorStyles.selectChip,
                      activeEvent && connectorStyles.selectChipActive
                    )}
                  >
                    {activeEvent ? <Check size={12} /> : null}
                    {eventLabels[kind]}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      }
      afterTitle={
        <>
          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>
              {t('bot.triggers.github.labelsFilter', 'Filter by Labels (Optional)')}
            </span>
            <Input
              value={labelsInput}
              onChange={(event) => setLabelsInput(event.target.value)}
              placeholder={t(
                'bot.triggers.github.labelsPlaceholder',
                'e.g. bug, regression, priority:high'
              )}
            />
          </div>

          <div {...stylex.props(styles.inlineSwitchRow)}>
            <div {...stylex.props(styles.titleStack)}>
              <span {...stylex.props(connectorStyles.fieldLabel)}>
                {t('bot.triggers.github.excludeBots', 'Ignore Bot Accounts')}
              </span>
              <span {...stylex.props(connectorStyles.fieldHint)}>
                {t(
                  'bot.triggers.github.excludeBotsHint',
                  'Skips noisy automated comments and PRs from dependabot, github-actions, etc.'
                )}
              </span>
            </div>
            <Switch checked={excludeBots} onCheckedChange={(checked) => setExcludeBots(checked)} />
          </div>
        </>
      }
    />
  );
}

function ScheduleConnectorForm(props: ConnectorPluginFormProps) {
  const { editDoc, machineTimeZone } = props;
  const { t } = useTranslation();
  const stableNow = useStableNow();
  const parsed = editDoc?.config ?? null;
  const existingTrigger = parsed?.pluginId === 'schedule' ? parsed.trigger : undefined;

  const [recurrence, setRecurrence] = useState<ScheduleRecurrence>(() =>
    existingTrigger && isTimedScheduleTrigger(existingTrigger)
      ? triggerToRecurrence(existingTrigger)
      : defaultScheduleRecurrence(machineTimeZone)
  );
  const [presetOverride, setPresetOverride] = useState<
    { readonly rev: number; readonly title: string; readonly instruction: string } | undefined
  >(undefined);

  const applySweepPreset = () => {
    setRecurrence({ kind: 'hours', every: 4, timeZone: machineTimeZone });
    setPresetOverride((prev) => ({
      rev: (prev?.rev ?? 0) + 1,
      title: t('bot.triggers.schedule.sweepPresetTitle', 'Sweep / Heartbeat'),
      instruction: BOT_SWEEP_DEFAULT_INSTRUCTION,
    }));
  };

  const handleBuildUpsert = (trimmedTitle: string) => {
    try {
      const trigger = applyScheduleRecurrence(
        withScheduleRecurrenceTimeZone(recurrence, machineTimeZone),
        getServerNow(),
        existingTrigger
      );
      return {
        title: trimmedTitle || t('bot.triggers.schedule.defaultTitle', 'Scheduled Check-in'),
        config: {
          pluginId: 'schedule' as const,
          trigger,
        },
      };
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  return (
    <ConnectorTriggerFormShell
      {...props}
      titlePlaceholder={t('bot.triggers.schedule.defaultTitle', 'Scheduled Check-in')}
      defaultInstruction={t(
        'bot.triggers.schedule.defaultPrompt',
        'Review current project tasks and open pull requests, and send me a concise progress summary.'
      )}
      presetOverride={presetOverride}
      beforeTitle={
        !editDoc ? (
          <div {...stylex.props(connectorStyles.chipRow)}>
            <button
              type="button"
              onClick={applySweepPreset}
              data-schedule-sweep-preset=""
              {...stylex.props(styles.templateChip, connectorStyles.subtleInteractive)}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>{t('bot.triggers.schedule.sweepPresetChip', 'Sweep / Heartbeat (4h)')}</span>
            </button>
          </div>
        ) : undefined
      }
      onBuildUpsert={handleBuildUpsert}
      afterTitle={
        <div {...stylex.props(connectorStyles.sectionCard, styles.recurrenceBox)}>
          <ScheduleRecurrenceEditor
            value={recurrence}
            onChange={setRecurrence}
            now={stableNow.getTime()}
            timeZone={machineTimeZone}
          />
        </div>
      }
    />
  );
}

/**
 * Pluggable UI form registry keyed by `ConnectorPluginId`.
 * Adding a new connector (Slack, Linear, Gmail, etc.) only requires adding
 * its Form component here without modifying `BotConnectorsPanel`.
 */
const CONNECTOR_PLUGIN_UI_REGISTRY: Partial<
  Record<ConnectorPluginId, ConnectorPluginUiDefinition>
> = {
  github: {
    newTitleKey: 'bot.triggers.github.newTitle',
    defaultNewTitle: 'Add GitHub Connector',
    editTitleKey: 'bot.triggers.github.editTitle',
    defaultEditTitle: 'Edit GitHub Connector',
    Form: GitHubConnectorForm,
  },
  schedule: {
    newTitleKey: 'bot.triggers.schedule.newTitle',
    defaultNewTitle: 'Add Schedule Connector',
    editTitleKey: 'bot.triggers.schedule.editTitle',
    defaultEditTitle: 'Edit Schedule Connector',
    Form: ScheduleConnectorForm,
  },
};

function resolvePanelHeader(args: {
  readonly view: PanelView;
  readonly activeChannelManifest: ConnectorPluginManifest | undefined;
  readonly viewedConnection: BotConnectionDoc | undefined;
  readonly viewedConnectionManifest: ConnectorPluginManifest | undefined;
  readonly activePluginUi: ConnectorPluginUiDefinition | undefined;
  readonly t: ReturnType<typeof useTranslation>['t'];
}): { readonly title: string; readonly subtitle: string } {
  const {
    view,
    activeChannelManifest,
    viewedConnection,
    viewedConnectionManifest,
    activePluginUi,
    t,
  } = args;
  if (view.kind === 'catalog') {
    return {
      title: t('bot.triggers.addConnector', 'Add Connector'),
      subtitle: t(
        'bot.triggers.hubSubtitle',
        'Connect IM channels, schedules, and external event sources to your Bot.'
      ),
    };
  }
  if (view.kind === 'connection_connect' && isChannelConnectorManifest(activeChannelManifest)) {
    const provider = t(activeChannelManifest.titleKey, activeChannelManifest.defaultTitle);
    const title = view.existingConnection
      ? t('bot.triggers.channel.editTitle', 'Edit {{provider}} Connection', { provider })
      : t('bot.triggers.channel.connectTitle', 'Connect {{provider}}', { provider });
    const subtitle = activeChannelManifest.channelUi.connectSubtitle
      ? resolveManifestText(
          t,
          activeChannelManifest.channelUi.connectSubtitle,
          activeChannelManifest.channelUi.connectSubtitleKey
        )
      : t(activeChannelManifest.descriptionKey, activeChannelManifest.defaultDescription);
    return { title, subtitle };
  }
  if (view.kind === 'connection_detail' && viewedConnection) {
    const title =
      viewedConnection.title ||
      (viewedConnectionManifest
        ? t(viewedConnectionManifest.titleKey, viewedConnectionManifest.defaultTitle)
        : t('bot.triggers.addConnector', 'Add Connector'));
    return {
      title,
      subtitle: t(
        'bot.triggers.channel.detailSubtitle',
        'Manage live connection status, owner DM pairing, and channel routing.'
      ),
    };
  }
  if (view.kind === 'plugin' && activePluginUi) {
    return {
      title: view.editDoc
        ? t(activePluginUi.editTitleKey, activePluginUi.defaultEditTitle)
        : t(activePluginUi.newTitleKey, activePluginUi.defaultNewTitle),
      subtitle: t(
        'bot.triggers.formSubtitle',
        'Configure connector rules, assistant instructions, and child-session delegation policy.'
      ),
    };
  }
  return {
    title: t('bot.triggers.addConnector', 'Add Connector'),
    subtitle: t(
      'bot.triggers.formSubtitle',
      'Configure connector rules, assistant instructions, and child-session delegation policy.'
    ),
  };
}

type UnifiedMountedItem =
  | {
      kind: 'connector';
      id: string;
      pluginId: ConnectorPluginId;
      title: string;
      summary: string;
      enabled: boolean;
      policyMode: BotTriggerPolicyMode;
      lastCheckAt?: number;
      lastTriggeredAt?: number;
      lastError?: string;
      doc: BotTriggerDoc;
    }
  | {
      kind: 'schedule';
      id: string;
      scheduleId: string;
      pluginId: 'schedule';
      title: string;
      summary: string;
      enabled: boolean;
      policyMode: BotTriggerPolicyMode;
      row: ScheduleRegistryRow;
      runtime?: ScheduleRuntimeRow;
    };

export function BotConnectorsPanel({
  coordinatorSessionId,
  botId,
  machineId,
  active = true,
  onOpenSession,
}: {
  coordinatorSessionId: SessionId;
  botId?: BotId;
  machineId?: string;
  active?: boolean;
  onOpenSession?: (sessionId: SessionId) => void;
}) {
  const { t, i18n } = useTranslation();
  const stableNow = useStableNow();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const resolvedBot = useWorkspaceBotById(botId ?? coordinatorSessionId);
  const coordinatorSession = useAtomValue(
    sessionMetaAtomFamily(getSessionRoomId(coordinatorSessionId))
  ) as SessionMeta | undefined;
  const { roles } = useWorkspaceAgentRoles();
  const machines = useAtomValue(getMachineMetaMapAtom);
  const schedules = useSchedules();

  const allSessions = useAtomValue(allSessionsIncludingArchivedAtom);
  const channelConversations = useMemo(
    () => listBotChannelConversations(allSessions, resolvedBot?.id),
    [allSessions, resolvedBot?.id]
  );

  const [view, setView] = useState<PanelView>({ kind: 'list' });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const effectiveMachineId = (machineId ?? coordinatorSession?.machineId) as MachineId | undefined;
  const targetMachine = effectiveMachineId ? machines.get(effectiveMachineId) : undefined;
  const machineTimeZone = targetMachine?.timeZone ?? getDeviceTimeZone();
  const machineDisplayName = targetMachine?.name?.trim() || effectiveMachineId || 'Local';
  const { summaryLabel: botModelSummary } = useBotRunConfigSummary({
    bot: resolvedBot,
    machineId: effectiveMachineId,
    agentConfigId: resolvedBot?.agentConfigId ?? coordinatorSession?.agentConfigId,
  });

  const {
    state: daemonState,
    effectiveCatalog,
    manifestById,
    dispatchAction: dispatchTriggerAction,
    refreshStatus,
  } = useBotConnectorDaemonState({
    coordinatorSessionId,
    machineId: effectiveMachineId,
    workspaceId,
    active,
  });
  const {
    connectorsStatus,
    lastCheckAtByTriggerId,
    triggers: daemonTriggers,
    connections: daemonConnections,
    runtimeById: connectionRuntimeById,
    pendingPairings,
    channelContexts,
    knownGroups,
  } = daemonState;

  const mountedConnections = useMemo(
    () =>
      [...daemonConnections].sort(
        (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id)
      ),
    [daemonConnections]
  );

  useEffect(() => {
    setView({ kind: 'list' });
  }, [coordinatorSessionId]);

  const mountedItems = useMemo<UnifiedMountedItem[]>(() => {
    const runtimeByScheduleId = new Map<string, ScheduleRuntimeRow>();
    for (const rt of schedules.runtimes) {
      if (!runtimeByScheduleId.has(rt.scheduleId)) {
        runtimeByScheduleId.set(rt.scheduleId, rt);
      }
    }

    const triggersById = new Map<string, BotTriggerDoc>();
    const items: UnifiedMountedItem[] = [];
    for (const doc of daemonTriggers) {
      triggersById.set(doc.id, doc);
      if (doc.id.startsWith('sched:')) continue;
      const liveCheckAt = Math.max(doc.lastCheckAt ?? 0, lastCheckAtByTriggerId[doc.id] ?? 0);
      const localizedSummary =
        doc.config?.pluginId === 'schedule'
          ? describeTrigger(doc.config.trigger, t, i18n.language)
          : (doc.summary ?? doc.instruction);
      items.push({
        kind: 'connector',
        id: doc.id,
        pluginId: doc.pluginId,
        title: doc.title,
        summary: localizedSummary,
        enabled: doc.enabled,
        policyMode: doc.policyMode,
        ...(liveCheckAt > 0 ? { lastCheckAt: liveCheckAt } : {}),
        lastTriggeredAt: doc.lastTriggeredAt,
        lastError: doc.lastError,
        doc,
      });
    }

    for (const row of schedules.rows) {
      const policyDoc = triggersById.get(schedulePolicyTriggerId(row.scheduleId));
      const targetsCurrentSession =
        row.destination.kind === 'existing_session' &&
        row.destination.sessionId === coordinatorSessionId;
      if ((targetsCurrentSession || Boolean(policyDoc)) && !row.scheduledMessage) {
        items.push({
          kind: 'schedule',
          id: schedulePolicyTriggerId(row.scheduleId),
          scheduleId: row.scheduleId,
          pluginId: 'schedule',
          title: row.title,
          summary: describeTrigger(row.trigger, t, i18n.language),
          enabled: row.enabled,
          policyMode: policyDoc?.policyMode ?? 'summarize_and_notify',
          row,
          runtime:
            schedules.runtimes.find(
              (rt) => rt.scheduleId === row.scheduleId && rt.machineId === row.machineId
            ) ?? runtimeByScheduleId.get(row.scheduleId),
        });
      }
    }

    return items;
  }, [
    coordinatorSessionId,
    daemonTriggers,
    i18n.language,
    lastCheckAtByTriggerId,
    schedules.rows,
    schedules.runtimes,
    t,
  ]);

  // While the user is on a channel detail screen waiting for connection or owner pairing,
  // refresh status every 4s so incoming pairing notices and live transport state appear automatically.
  const viewedConnection =
    view.kind === 'connection_detail'
      ? mountedConnections.find((c) => c.id === view.connectionId)
      : undefined;
  const shouldPollConnectionDetail =
    active &&
    view.kind === 'connection_detail' &&
    shouldPollBotConnection(
      viewedConnection,
      viewedConnection ? connectionRuntimeById[viewedConnection.id] : undefined,
      effectiveMachineId
    );

  usePoll(shouldPollConnectionDetail, 4_000, refreshStatus);

  const handleSelectPlugin = (plugin: ConnectorPluginManifest) => {
    if (plugin.status !== 'available') return;
    if (isChannelConnectorManifest(plugin)) {
      const existingConnection = mountedConnections.find((c) => c.pluginId === plugin.id);
      if (existingConnection) {
        setView({ kind: 'connection_detail', connectionId: existingConnection.id });
      } else {
        setView({ kind: 'connection_connect', pluginId: plugin.id });
      }
      return;
    }
    if (!CONNECTOR_PLUGIN_UI_REGISTRY[plugin.id]) return;
    setView({ kind: 'plugin', pluginId: plugin.id });
  };

  const handleToggleItem = (item: UnifiedMountedItem) =>
    runWithBusy(setBusyId, item.id, async () => {
      if (item.kind === 'connector') {
        await dispatchTriggerAction({
          kind: 'toggle',
          triggerId: item.id,
          enabled: !item.enabled,
        });
      } else if (runtime && currentUserId) {
        const repo = await openScheduleRepository(runtime);
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.setEnabled({
            scheduleId: item.scheduleId,
            enabled: !item.enabled,
            actorId: currentUserId,
            now: getServerNow(),
            activationId: uuid(),
            requestId: uuid(),
          })
        );
      }
    });

  const handleFlipPolicy = (item: UnifiedMountedItem) => {
    const nextMode: BotTriggerPolicyMode =
      item.policyMode === 'auto_delegate' ? 'summarize_and_notify' : 'auto_delegate';
    return runWithBusy(setBusyId, item.id, () =>
      dispatchTriggerAction({
        kind: 'set_policy',
        triggerId: item.id,
        ...(item.kind === 'schedule' ? { scheduleId: item.scheduleId, title: item.title } : {}),
        policy: {
          mode: nextMode,
          ...(item.kind === 'connector' && item.doc.allowedRoleIds?.length
            ? { allowedRoleIds: item.doc.allowedRoleIds }
            : {}),
          maxChildrenPerRun: 2,
          ...(item.kind === 'connector' && item.doc.deliveryTargets?.length
            ? {
                deliveryTargets: item.doc.deliveryTargets,
                ...(item.doc.primaryChatDelivery
                  ? { primaryChatDelivery: item.doc.primaryChatDelivery }
                  : {}),
              }
            : {}),
        },
      })
    );
  };

  const handleRunNow = (item: UnifiedMountedItem) =>
    runWithBusy(setBusyId, item.id, async () => {
      if (item.kind === 'connector') {
        const reply = await dispatchTriggerAction({ kind: 'run_now', triggerId: item.id });
        if (reply) {
          toast.success(
            item.pluginId === 'schedule'
              ? t('schedules.runStarted', 'Run requested for “{{title}}”.', { title: item.title })
              : t('bot.triggers.checkedToast', 'Checked “{{title}}” for new events', {
                  title: item.title,
                })
          );
        }
      } else if (runtime && currentUserId) {
        const repo = await openScheduleRepository(runtime);
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.requestRun({
            scheduleId: item.scheduleId,
            actorId: currentUserId,
            manualRunId: uuid(),
            now: getServerNow(),
          })
        );
        toast.success(
          t('schedules.runStarted', 'Run requested for “{{title}}”.', { title: item.title })
        );
      }
    });

  const handleDeleteItem = (item: UnifiedMountedItem) =>
    runWithBusy(setBusyId, item.id, async () => {
      if (item.kind === 'connector') {
        await dispatchTriggerAction({ kind: 'delete', triggerId: item.id });
      } else if (runtime && currentUserId) {
        const repo = await openScheduleRepository(runtime);
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.delete(item.scheduleId, currentUserId, getServerNow())
        );
        await dispatchTriggerAction({ kind: 'delete', triggerId: item.id });
      }
    });

  const resolveItemStatus = useCallback(
    (item: UnifiedMountedItem): ConnectorItemStatus => {
      if (item.kind === 'schedule') {
        const state = describeScheduleState(t, item.row, item.runtime, {
          timeZone: scheduleRowTimeZone(item.row),
          now: stableNow.getTime(),
          locale: i18n.language,
        });
        const tone: ConnectorItemStatusTone =
          state.tone === 'attention'
            ? item.runtime?.queueState === 'blocked'
              ? 'danger'
              : 'warning'
            : state.tone === 'progress'
              ? 'accent'
              : state.tone === 'normal'
                ? 'success'
                : 'muted';
        return {
          label: state.label,
          tone,
          ...(state.detail ? { detail: state.detail } : {}),
        };
      }

      if (!item.enabled) {
        return {
          label: t('bot.triggers.status.paused', 'Paused'),
          tone: 'muted',
        };
      }
      if (item.lastError) {
        return {
          label: t('bot.triggers.status.error', 'Error'),
          tone: 'danger',
          detail: item.lastError,
        };
      }
      const pluginStatus = connectorsStatus?.plugins[item.pluginId];
      if (pluginStatus?.status === 'needs_auth') {
        return {
          label: t('bot.triggers.status.needsAuth', 'Sign in required'),
          tone: 'warning',
        };
      }
      if (pluginStatus?.status === 'connected' || pluginStatus?.status === 'local_cli') {
        return {
          label:
            pluginStatus.source === 'gh'
              ? t('bot.triggers.status.ghCli', 'GitHub CLI')
              : t('bot.triggers.status.connected', 'Connected'),
          tone: 'success',
        };
      }
      const manifest = manifestById.get(item.pluginId);
      if (manifest?.deliveryMode === 'push') {
        return {
          label: t('bot.triggers.webhook.pushBadge', 'Push ready'),
          tone: 'success',
        };
      }
      return {
        label: t('bot.triggers.status.active', 'Active'),
        tone: 'success',
      };
    },
    [connectorsStatus?.plugins, i18n.language, manifestById, stableNow, t]
  );

  const renderPluginStatusBadge = (plugin: ConnectorPluginManifest) => {
    if (plugin.status === 'coming_soon') {
      return (
        <span {...stylex.props(connectorStyles.statusPill)}>
          {t('bot.triggers.status.comingSoon', 'Coming soon')}
        </span>
      );
    }
    const status = connectorsStatus?.plugins[plugin.id];
    if (isChannelConnectorManifest(plugin)) {
      const existingConn = mountedConnections.find((c) => c.pluginId === plugin.id);
      if (existingConn) {
        const connStatus = resolveConnectionStatus(
          existingConn,
          connectionRuntimeById[existingConn.id],
          t
        );
        return (
          <span
            {...stylex.props(connectorStyles.statusPill, getStatusPillToneStyle(connStatus.tone))}
          >
            {connStatus.label}
          </span>
        );
      }
      return (
        <span {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillAccent)}>
          {t('bot.triggers.channel.channelBadge', 'IM Channel')}
        </span>
      );
    }
    if (status?.status === 'builtin' || (!status && plugin.authKind === 'none')) {
      return (
        <span {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillSuccess)}>
          {t('bot.triggers.status.builtin', 'Built-in')}
        </span>
      );
    }
    if (!status) return null;
    if (status.status === 'connected' || status.status === 'local_cli') {
      return (
        <span {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillSuccess)}>
          {status.source === 'gh'
            ? t('bot.triggers.status.ghCli', 'GitHub CLI')
            : t('bot.triggers.status.connected', 'Connected')}
        </span>
      );
    }
    return (
      <span {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillWarn)}>
        {t('bot.triggers.status.needsAuth', 'Sign in required')}
      </span>
    );
  };

  const activePluginUi =
    view.kind === 'plugin' ? CONNECTOR_PLUGIN_UI_REGISTRY[view.pluginId] : undefined;
  const activeConnectionConnectManifest =
    view.kind === 'connection_connect' ? manifestById.get(view.pluginId) : undefined;
  const viewedConnectionManifest = viewedConnection
    ? manifestById.get(viewedConnection.pluginId)
    : undefined;
  const panelHeader =
    view.kind === 'list'
      ? null
      : resolvePanelHeader({
          view,
          activeChannelManifest: activeConnectionConnectManifest,
          viewedConnection,
          viewedConnectionManifest,
          activePluginUi,
          t,
        });
  const totalMountedCount = mountedConnections.length + mountedItems.length;

  const handleBack = () => {
    if (view.kind === 'plugin' && !view.editDoc) {
      setView({ kind: 'catalog' });
      return;
    }
    if (view.kind === 'connection_connect') {
      if (view.existingConnection) {
        setView({ kind: 'connection_detail', connectionId: view.existingConnection.id });
      } else {
        setView({ kind: 'catalog' });
      }
      return;
    }
    setView({ kind: 'list' });
  };

  return (
    <div {...stylex.props(styles.panel)} data-testid="coordinator-connectors-panel">
      <div {...stylex.props(styles.headerBar)}>
        <div {...stylex.props(styles.headerLeft)}>
          {view.kind !== 'list' ? (
            <button
              type="button"
              onClick={handleBack}
              aria-label={
                view.kind === 'catalog' ||
                view.kind === 'connection_detail' ||
                (view.kind === 'plugin' && view.editDoc)
                  ? t('bot.triggers.backToList', 'Back to connectors')
                  : t('bot.triggers.backToHub', 'Back to connector catalog')
              }
              {...stylex.props(styles.backBtn, connectorStyles.hoverSubtle)}
            >
              <ArrowLeft size={14} />
            </button>
          ) : null}

          {view.kind === 'list' ? (
            <span {...stylex.props(styles.summaryCount)}>
              {t('bot.triggers.mountedSection', 'Added Connectors')} ({totalMountedCount})
            </span>
          ) : (
            <div {...stylex.props(styles.titleStack)}>
              <span {...stylex.props(styles.titleMain)}>{panelHeader?.title}</span>
              <span {...stylex.props(styles.titleSub)}>{panelHeader?.subtitle}</span>
            </div>
          )}
        </div>

        {view.kind === 'list' ? (
          <button
            type="button"
            onClick={() => setView({ kind: 'catalog' })}
            data-coordinator-add-connector=""
            {...stylex.props(
              styles.addHeaderBtn,
              connectorStyles.accentSelected,
              connectorStyles.accentText
            )}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{t('bot.triggers.addConnector', 'Add Connector')}</span>
          </button>
        ) : null}
      </div>

      {view.kind === 'connection_connect' &&
      isChannelConnectorManifest(activeConnectionConnectManifest) ? (
        <SchemaDrivenChannelConnectForm
          key={`${activeConnectionConnectManifest.id}:${view.existingConnection?.id ?? 'new'}`}
          manifest={activeConnectionConnectManifest}
          botName={resolvedBot?.name || 'Bot'}
          existingConnection={view.existingConnection}
          saving={saving}
          onSavingChange={setSaving}
          onDispatchAction={dispatchTriggerAction}
          onConnected={(connectionId) => setView({ kind: 'connection_detail', connectionId })}
          onCancel={handleBack}
        />
      ) : view.kind === 'connection_detail' && viewedConnection ? (
        <ChannelConnectionDetailView
          connection={viewedConnection}
          manifest={viewedConnectionManifest}
          runtimeStatus={connectionRuntimeById[viewedConnection.id]}
          machineName={machineDisplayName}
          pendingPairings={pendingPairings.filter((p) => p.connectionId === viewedConnection.id)}
          channelContexts={channelContexts.filter((c) => c.connectionId === viewedConnection.id)}
          knownGroups={knownGroups.filter((g) => g.connectionId === viewedConnection.id)}
          stableNow={stableNow}
          saving={saving}
          onSavingChange={setSaving}
          onDispatchAction={dispatchTriggerAction}
          onRefreshStatus={refreshStatus}
          onEditCredentials={() =>
            setView({
              kind: 'connection_connect',
              pluginId: viewedConnection.pluginId,
              existingConnection: viewedConnection,
            })
          }
          onOpenSession={onOpenSession}
          onDeleted={() => setView({ kind: 'list' })}
        />
      ) : view.kind === 'plugin' && activePluginUi ? (
        <activePluginUi.Form
          key={`${view.pluginId}:${view.editDoc?.id ?? 'new'}`}
          editDoc={view.editDoc}
          pluginStatus={connectorsStatus?.plugins[view.pluginId]}
          roles={roles}
          connections={mountedConnections}
          knownGroups={knownGroups}
          machineTimeZone={machineTimeZone}
          saving={saving}
          onSavingChange={setSaving}
          onDispatchTriggerAction={dispatchTriggerAction}
          onSaved={() => setView({ kind: 'list' })}
          onCancel={handleBack}
        />
      ) : (
        <div {...stylex.props(connectorStyles.bodyScroll)}>
          {view.kind === 'list' && onOpenSession ? (
            <BotChannelConversations
              conversations={channelConversations}
              connections={mountedConnections}
              now={stableNow}
              onOpenSession={onOpenSession}
            />
          ) : null}
          {view.kind === 'list' ? (
            totalMountedCount === 0 ? (
              <div {...stylex.props(styles.emptyBox)}>
                <span {...stylex.props(styles.emptyIconTile, connectorStyles.subtleFill)}>
                  <Plug size={18} />
                </span>
                <p {...stylex.props(styles.emptyText)}>
                  {t(
                    'bot.triggers.emptyMounted',
                    'No connectors added yet. Click "Add Connector" to connect IM channels, schedules, GitHub, or other sources.'
                  )}
                </p>
                <Button
                  variant="primary"
                  onClick={() => setView({ kind: 'catalog' })}
                  data-coordinator-empty-add-connector=""
                >
                  <Plus size={14} />
                  {t('bot.triggers.addConnector', 'Add Connector')}
                </Button>
              </div>
            ) : (
              <div {...stylex.props(styles.mountedList)}>
                {botModelSummary ? (
                  <div
                    {...stylex.props(styles.botModelBar)}
                    data-testid="bot-connectors-model-summary"
                  >
                    <span {...stylex.props(styles.botModelBarLeft)}>
                      <Cpu size={13} aria-hidden="true" />
                      <span {...stylex.props(styles.botModelBarValue)}>{botModelSummary}</span>
                    </span>
                    <span {...stylex.props(styles.botModelBarHint)}>
                      {t('bot.runConfig.sharedWithConnectors', 'Follows Bot model')}
                    </span>
                  </div>
                ) : null}
                {mountedConnections.map((conn) => {
                  const isBusy = busyId === conn.id;
                  const status = resolveConnectionStatus(conn, connectionRuntimeById[conn.id], t);
                  const connPending = pendingPairings.filter((p) => p.connectionId === conn.id);
                  const connContexts = channelContexts.filter((c) => c.connectionId === conn.id);
                  const boundIdentityCount = getBotConnectionBoundIdentityCount(conn);
                  const isPaired = boundIdentityCount > 0;
                  const metaBase = isPaired
                    ? t('bot.triggers.channel.pairedSummary', 'Owner bound ({{count}})', {
                        count: boundIdentityCount,
                      })
                    : connPending.length > 0
                      ? t(
                          'bot.triggers.channel.pendingPairingSummary',
                          'Pairing code waiting confirmation'
                        )
                      : t(
                          'bot.triggers.channel.unpairedSummary',
                          'Not paired yet — click to bind owner'
                        );
                  const meta =
                    connContexts.length > 0
                      ? `${metaBase} · ${t('bot.triggers.channel.chatCount', '{{count}} chat(s)', {
                          count: connContexts.length,
                        })}`
                      : metaBase;
                  return (
                    <MountedConnectorCard
                      key={conn.id}
                      testId={`mounted-connection-${conn.id}`}
                      pluginId={conn.pluginId}
                      title={conn.title}
                      status={status}
                      summary={
                        [conn.remoteBotName, conn.accountLabel].filter(Boolean).join(' · ') ||
                        conn.pluginId
                      }
                      meta={meta}
                      enabled={conn.enabled}
                      busy={isBusy}
                      onToggle={(checked) =>
                        void runWithBusy(setBusyId, conn.id, () =>
                          dispatchTriggerAction({
                            kind: 'connection_toggle',
                            connectionId: conn.id,
                            enabled: checked,
                          })
                        )
                      }
                      footerLeft={
                        <button
                          type="button"
                          onClick={() =>
                            setView({ kind: 'connection_detail', connectionId: conn.id })
                          }
                          data-testid={`manage-connection-${conn.id}`}
                          {...stylex.props(
                            styles.policyChip,
                            connectorStyles.subtleInteractive,
                            isPaired && connectorStyles.accentSelected,
                            isPaired && connectorStyles.accentText
                          )}
                        >
                          {isPaired ? <MessageSquare size={11} /> : <KeyRound size={11} />}
                          {isPaired
                            ? t('bot.triggers.channel.manageChannel', 'Channel & Pairing')
                            : t('bot.triggers.channel.pairNow', 'Bind Owner')}
                        </button>
                      }
                      footerActions={
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              setView({ kind: 'connection_detail', connectionId: conn.id })
                            }
                            title={t('bot.triggers.channel.manageChannel', 'Channel & Pairing')}
                            {...stylex.props(connectorStyles.iconActionBtn)}
                          >
                            <Settings2 size={13} />
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void runWithBusy(setBusyId, conn.id, () =>
                                dispatchTriggerAction({
                                  kind: 'connection_delete',
                                  connectionId: conn.id,
                                })
                              )
                            }
                            title={t('bot.triggers.channel.disconnect', 'Disconnect')}
                            {...stylex.props(
                              connectorStyles.iconActionBtn,
                              connectorStyles.iconActionDanger
                            )}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      }
                    />
                  );
                })}

                {mountedItems.map((item) => {
                  const isBusy = busyId === item.id;
                  const isDelegate = item.policyMode === 'auto_delegate';
                  const status = resolveItemStatus(item);
                  const manifest = manifestById.get(item.pluginId);
                  const pluginUi = CONNECTOR_PLUGIN_UI_REGISTRY[item.pluginId];
                  const canManualCheck =
                    item.kind === 'schedule' || manifest?.deliveryMode !== 'push';
                  const metaParts: string[] = [];
                  if (item.kind === 'connector') {
                    if (item.lastCheckAt && item.pluginId !== 'schedule') {
                      metaParts.push(
                        t('bot.triggers.meta.lastChecked', 'Checked {{time}}', {
                          time: formatLocalizedRelativeTime(item.lastCheckAt, t, stableNow),
                        })
                      );
                    }
                    if (item.lastTriggeredAt) {
                      metaParts.push(
                        t('bot.triggers.meta.lastTriggered', 'Last triggered {{time}}', {
                          time: formatLocalizedRelativeTime(item.lastTriggeredAt, t, stableNow),
                        })
                      );
                    }
                    if (item.doc.deliveryTargets && item.doc.deliveryTargets.length > 0) {
                      const targetLabels = item.doc.deliveryTargets.map((target) => {
                        const conn = mountedConnections.find((c) => c.id === target.connectionId);
                        if (target.kind === 'connection_owner_dm') {
                          const dmLabel = t('bot.triggers.delivery.ownerDm', 'Owner DM');
                          return conn ? `${conn.title} · ${dmLabel}` : dmLabel;
                        }
                        const known = knownGroups.find(
                          (g) =>
                            g.connectionId === target.connectionId && g.chatId === target.chatId
                        );
                        return (
                          known?.title?.trim() ||
                          target.label?.trim() ||
                          maskExternalId(target.chatId)
                        );
                      });
                      metaParts.push(
                        item.doc.primaryChatDelivery === 'always'
                          ? t(
                              'bot.triggers.delivery.cardMetaWithMainChat',
                              'Sends to {{targets}} · Main chat',
                              { targets: targetLabels.join(', ') }
                            )
                          : t('bot.triggers.delivery.cardMeta', 'Sends to {{targets}}', {
                              targets: targetLabels.join(', '),
                            })
                      );
                    }
                  }
                  return (
                    <MountedConnectorCard
                      key={item.id}
                      testId={`mounted-connector-${item.id}`}
                      pluginId={item.pluginId}
                      title={item.title}
                      status={status}
                      summary={item.summary}
                      meta={metaParts.length > 0 ? metaParts.join(' · ') : undefined}
                      enabled={item.enabled}
                      busy={isBusy}
                      onToggle={() => void handleToggleItem(item)}
                      footerLeft={
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleFlipPolicy(item)}
                          title={t(
                            'bot.triggers.policy.clickToSwitch',
                            'Click to switch between Notify Only and Auto-Delegate'
                          )}
                          {...stylex.props(
                            styles.policyChip,
                            connectorStyles.subtleInteractive,
                            isDelegate && connectorStyles.accentSelected,
                            isDelegate && connectorStyles.accentText
                          )}
                        >
                          {isDelegate ? <Sparkles size={11} /> : <Bell size={11} />}
                          {isDelegate
                            ? t('bot.triggers.policy.badgeDelegate', 'Auto-delegate')
                            : t('bot.triggers.policy.badgeNotify', 'Notify only')}
                        </button>
                      }
                      footerActions={
                        <>
                          {canManualCheck ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleRunNow(item)}
                              title={
                                item.pluginId === 'schedule'
                                  ? t('bot.triggers.runNow', 'Run now')
                                  : t('bot.triggers.checkNow', 'Check now')
                              }
                              {...stylex.props(connectorStyles.iconActionBtn)}
                            >
                              {item.pluginId === 'schedule' ? (
                                <Play size={13} />
                              ) : (
                                <RefreshCw size={13} />
                              )}
                            </button>
                          ) : null}

                          {item.kind === 'connector' && pluginUi ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                setView({
                                  kind: 'plugin',
                                  pluginId: item.pluginId,
                                  editDoc: item.doc,
                                })
                              }
                              title={t('common.edit', 'Edit')}
                              {...stylex.props(connectorStyles.iconActionBtn)}
                            >
                              <Pencil size={13} />
                            </button>
                          ) : null}

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDeleteItem(item)}
                            title={t('common.delete', 'Delete')}
                            {...stylex.props(
                              connectorStyles.iconActionBtn,
                              connectorStyles.iconActionDanger
                            )}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      }
                    />
                  );
                })}
              </div>
            )
          ) : (
            <div {...stylex.props(styles.catalogList)} data-testid="connector-plugin-grid">
              {effectiveCatalog.map((plugin) => {
                const available =
                  plugin.status === 'available' &&
                  Boolean(
                    isChannelConnectorManifest(plugin) || CONNECTOR_PLUGIN_UI_REGISTRY[plugin.id]
                  );
                return (
                  <button
                    key={plugin.id}
                    type="button"
                    disabled={!available}
                    data-connector-card={plugin.id}
                    onClick={() => handleSelectPlugin(plugin)}
                    {...stylex.props(
                      styles.pluginCard,
                      connectorStyles.hoverAccentBorder,
                      connectorStyles.hoverSubtleFill,
                      !available && styles.pluginCardDisabled,
                      !available && connectorStyles.cardDisabledSurface
                    )}
                  >
                    <div {...stylex.props(styles.pluginCardTop)}>
                      <span {...stylex.props(styles.logoTile, connectorStyles.subtleFill)}>
                        <ConnectorBrandLogo pluginId={plugin.id} size={20} />
                      </span>
                      {renderPluginStatusBadge(plugin)}
                    </div>
                    <div {...stylex.props(styles.pluginCardBody)}>
                      <div {...stylex.props(styles.pluginCardTitleRow)}>
                        <span {...stylex.props(styles.pluginCardTitle)}>
                          {t(plugin.titleKey, plugin.defaultTitle)}
                        </span>
                        {available ? <ChevronRight size={14} /> : null}
                      </div>
                      <span {...stylex.props(styles.pluginCardDesc)}>
                        {t(plugin.descriptionKey, plugin.defaultDescription)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

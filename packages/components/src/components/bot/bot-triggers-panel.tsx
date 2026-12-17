import * as stylex from '@stylexjs/stylex';
import {
  CONNECTOR_PLUGIN_CATALOG,
  GITHUB_TRIGGER_EVENT_KINDS,
  applyScheduleRecurrence,
  defaultScheduleRecurrence,
  getDeviceTimeZone,
  getServerNow,
  getSessionRoomId,
  isTimedScheduleTrigger,
  maskExternalId,
  normalizeBotTriggersMap,
  parseConnectorTriggerConfig,
  resolveGitHubTriggerRepos,
  schedulePolicyTriggerId,
  triggerToRecurrence,
  withScheduleRecurrenceTimeZone,
  type BotChannelContextSummary,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotId,
  type ConnectorPluginId,
  type ConnectorPluginManifest,
  type ConnectorPluginStatus,
  type BotConnectorStatusSummary,
  type BotTriggerAction,
  type BotTriggerDeliveryTarget,
  type BotTriggerDoc,
  type BotTriggerPolicyMode,
  type GitHubTriggerEventKind,
  type MachineId,
  type ScheduleRecurrence,
  type ScheduleRegistryRow,
  type ScheduleRuntimeRow,
  type SessionBotTriggersResponse,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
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
  CalendarClock,
  Check,
  ChevronRight,
  KeyRound,
  MessageSquare,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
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
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  describeScheduleState,
  describeTrigger,
  scheduleRowTimeZone,
} from '@/components/schedules/schedule-format';
import { ScheduleRecurrenceEditor } from '@/components/schedules/schedule-recurrence-editor';
import { useSchedules } from '@/hooks/use-schedules';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useStableNow } from '@/hooks/use-stable-now';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import {
  useWorkspaceBotById,
  useWorkspaceBotConnections,
  useWorkspaceBotTriggers,
} from '@/hooks/use-workspace-bots-catalog';
import { feishuConnectionUiPlugin, type ConnectionPluginUiDefinition } from './feishu-connector-ui';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { toast } from '@/lib/toast';

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 40%)`;
const SUCCESS_SOFT = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const WARNING_SOFT = `color-mix(in oklab, transparent, ${colors.warning} 15%)`;
const DANGER_SOFT = `color-mix(in oklab, transparent, ${colors.destructive} 14%)`;
const SUBTLE_FILL = `color-mix(in oklab, transparent, ${colors.label} 4.5%)`;
const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 8%)`;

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
    containerType: 'inline-size',
    containerName: 'connectors',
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
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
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
    fontSize: 11,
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
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },

  bodyScroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[3],
    overflowY: 'auto',
    flex: 1,
    minHeight: 0,
  },

  mountedList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  connectorCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 11,
    paddingInline: space[3],
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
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
    fontSize: 11,
    lineHeight: '1.4',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  connectorError: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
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
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: `color-mix(in oklab, transparent, ${colors.separator} 60%)`,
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
    paddingInline: 8,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: SUBTLE_FILL, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: 11,
    fontWeight: 500,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
  policyChipDelegate: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
  },
  iconActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 26,
    height: 26,
    borderRadius: radius.medium,
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  iconActionDanger: {
    color: { default: colors.secondaryLabel, ':hover': colors.destructive },
    backgroundColor: { default: 'transparent', ':hover': DANGER_SOFT },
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
    backgroundColor: SUBTLE_FILL,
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
    padding: 12,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.separator, ':hover': ACCENT_BORDER },
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_FILL },
    textAlign: 'left',
    cursor: 'pointer',
    transitionProperty: 'border-color, background-color',
    transitionDuration: '140ms',
  },
  pluginCardDisabled: {
    borderColor: { default: colors.separator, ':hover': colors.separator },
    backgroundColor: { default: colors.elevatedBackground, ':hover': colors.elevatedBackground },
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
    backgroundColor: SUBTLE_FILL,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    flexShrink: 0,
  },
  logoTileSmall: {
    width: 32,
    height: 32,
  },
  statusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 20,
    paddingInline: 7,
    borderRadius: radius.full,
    backgroundColor: SUBTLE_FILL,
    color: colors.secondaryLabel,
    fontSize: 11,
    lineHeight: '1',
    fontWeight: 500,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  statusPillSuccess: {
    backgroundColor: SUCCESS_SOFT,
    color: colors.success,
  },
  statusPillAccent: {
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
  },
  statusPillWarn: {
    backgroundColor: WARNING_SOFT,
    color: colors.warning,
  },
  statusPillDanger: {
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: radius.full,
    backgroundColor: 'currentColor',
    flexShrink: 0,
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

  formStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
  },
  fieldBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
  },
  fieldHint: {
    fontSize: 11,
    lineHeight: '1.4',
    color: colors.secondaryLabel,
  },
  chipRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 6,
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
  selectChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 26,
    paddingInline: 9,
    borderRadius: radius.full,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: 12,
    cursor: 'pointer',
  },
  selectChipActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
    color: colors.accent,
    fontWeight: 500,
  },
  templateChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 4,
    paddingInline: 8,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: SUBTLE_FILL, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: 11,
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
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_FILL },
    textAlign: 'left',
    cursor: 'pointer',
  },
  modeCardSelected: {
    borderColor: ACCENT_BORDER,
    backgroundColor: { default: ACCENT_SOFT, ':hover': ACCENT_SOFT },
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
    fontSize: 11,
    lineHeight: '1.45',
    color: colors.secondaryLabel,
  },
  recurrenceBox: {
    padding: 10,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
  },
});

export function ConnectorBrandLogo({
  pluginId,
  size = 20,
}: {
  pluginId: ConnectorPluginId;
  size?: number;
}) {
  switch (pluginId) {
    case 'schedule':
      return <CalendarClock size={size} style={{ color: '#6366F1' }} />;
    case 'github':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
        </svg>
      );
    case 'linear':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" stroke="#5E6AD2" strokeWidth="2" />
          <path
            d="M4.8 14.8 9.2 19.2M3.6 10.7 13.3 20.4M6.2 6.2 17.8 17.8"
            stroke="#5E6AD2"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'slack':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="13" y="3" width="3.6" height="8.5" rx="1.8" fill="#2EB67D" />
          <circle cx="18.8" cy="9.7" r="1.8" fill="#2EB67D" />
          <rect x="12.5" y="13" width="8.5" height="3.6" rx="1.8" fill="#ECB22E" />
          <circle cx="14.3" cy="18.8" r="1.8" fill="#ECB22E" />
          <rect x="7.4" y="12.5" width="3.6" height="8.5" rx="1.8" fill="#E01E5A" />
          <circle cx="5.2" cy="14.3" r="1.8" fill="#E01E5A" />
          <rect x="3" y="7.4" width="8.5" height="3.6" rx="1.8" fill="#36C5F0" />
          <circle cx="9.7" cy="5.2" r="1.8" fill="#36C5F0" />
        </svg>
      );
    case 'gmail':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3 7.2V18a1.8 1.8 0 0 0 1.8 1.8h2.2V10.6L12 14.3l5-3.7v9.2h2.2A1.8 1.8 0 0 0 21 18V7.2a2 2 0 0 0-3.2-1.6L12 9.9 6.2 5.6A2 2 0 0 0 3 7.2Z"
            fill="#EA4335"
          />
          <path d="M3 7.2V18a1.8 1.8 0 0 0 1.8 1.8H7V10.6L3 7.6V7.2Z" fill="#4285F4" />
          <path d="M21 7.2V18a1.8 1.8 0 0 1-1.8 1.8H17V10.6l4-3v-.4Z" fill="#34A853" />
        </svg>
      );
    case 'feishu':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4.2 5.4c2.7 1.3 6.2 3.4 9.5 6.3l-4.2 3.2c-2.6-2.4-4.4-5.4-5.3-9.5Z"
            fill="#00D6B9"
          />
          <path
            d="M19.8 6.8c-2.8 1.5-5.9 3.6-8.7 6.4l3.5 3.6c2.6-2.8 4.4-6.1 5.2-10Z"
            fill="#3370FF"
          />
          <path
            d="M9.5 14.9 14.6 16.8c-1.8 1.5-4.3 2.5-7.4 2.8 1-1.6 1.8-3.1 2.3-4.7Z"
            fill="#1456F0"
          />
        </svg>
      );
    case 'webhook':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="6.5" r="2.8" stroke="#F59E0B" strokeWidth="2" />
          <circle cx="6.8" cy="16.5" r="2.8" stroke="#F59E0B" strokeWidth="2" />
          <circle cx="17.2" cy="16.5" r="2.8" stroke="#F59E0B" strokeWidth="2" />
          <path
            d="M10.5 8.9 7.9 13.9M13.5 8.9l2.6 5M9.6 16.5h4.8"
            stroke="#F59E0B"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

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

type ConnectorItemStatusTone = 'success' | 'accent' | 'warning' | 'danger' | 'muted';

type ConnectorItemStatus = {
  readonly label: string;
  readonly tone: ConnectorItemStatusTone;
  readonly detail?: string;
};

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
  readonly renderPermissionModeCards: (
    selected: BotTriggerPolicyMode,
    onSelect: (next: BotTriggerPolicyMode) => void
  ) => ReactNode;
}

interface ConnectorPluginUiDefinition {
  readonly newTitleKey: string;
  readonly defaultNewTitle: string;
  readonly editTitleKey?: string;
  readonly defaultEditTitle?: string;
  readonly supportsEdit: boolean;
  readonly Form: ComponentType<ConnectorPluginFormProps>;
}

const CONNECTOR_MANIFEST_BY_ID = new Map<ConnectorPluginId, ConnectorPluginManifest>(
  CONNECTOR_PLUGIN_CATALOG.map((manifest) => [manifest.id, manifest])
);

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
    <div {...stylex.props(styles.fieldBlock)}>
      <span {...stylex.props(styles.fieldLabel)}>
        {t(
          'bot.triggers.policy.allowedRolesLabel',
          'Restrict Auto-Delegated Agent Roles (Optional)'
        )}
      </span>
      <div {...stylex.props(styles.chipRow)}>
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
              {...stylex.props(styles.selectChip, selected && styles.selectChipActive)}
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
}: {
  connections: readonly BotConnectionDoc[];
  knownGroups: readonly BotConnectionGroupSummary[];
  selectedTargets: readonly BotTriggerDeliveryTarget[];
  onChange: (next: BotTriggerDeliveryTarget[]) => void;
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
    <div {...stylex.props(styles.fieldBlock)}>
      <span {...stylex.props(styles.fieldLabel)}>
        {t('bot.triggers.delivery.label', 'Also Send Summary To (Optional)')}
      </span>
      <span {...stylex.props(styles.fieldHint)}>
        {t(
          'bot.triggers.delivery.hint',
          'Forward the trigger summary directly to connected IM groups or your DM without interrupting your main chat.'
        )}
      </span>
      <div {...stylex.props(styles.chipRow)}>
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
                {...stylex.props(styles.selectChip, dmSelected && styles.selectChipActive)}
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
                    {...stylex.props(styles.selectChip, selected && styles.selectChipActive)}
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
            {...stylex.props(styles.selectChip, styles.selectChipActive)}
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
                'Or paste group chat_id (e.g. oc_...)'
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
    </div>
  );
}

function GitHubConnectorForm({
  editDoc,
  pluginStatus,
  roles,
  connections,
  knownGroups,
  saving,
  onSavingChange,
  onDispatchTriggerAction,
  onSaved,
  onCancel,
  renderPermissionModeCards,
}: ConnectorPluginFormProps) {
  const { t } = useTranslation();
  const parsed = useMemo(
    () => (editDoc ? parseConnectorTriggerConfig(editDoc.configJson) : null),
    [editDoc]
  );
  const suggestedRepos = pluginStatus?.hints?.suggestedRepos ?? [];

  const [title, setTitle] = useState(() => editDoc?.title ?? '');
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
  const [instruction, setInstruction] = useState(() =>
    editDoc
      ? editDoc.instruction
      : t(
          'bot.triggers.github.defaultInstruction',
          'When new matching GitHub activity arrives, summarize the key points, impact, and suggested next step for me.'
        )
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

  const handleSave = async () => {
    const pendingTokens = parseRepoTokens(repoInput);
    const invalidPending = pendingTokens.find((token) => !isValidRepoFullName(token));
    if (invalidPending) {
      toast.error(t('bot.triggers.github.invalidRepo', 'Enter a repository in owner/repo format.'));
      return;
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
      return;
    }
    if (!instruction.trim()) {
      toast.error(t('bot.triggers.requireInstruction', 'Describe what the assistant should do.'));
      return;
    }
    const labels = labelsInput
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const repoTitleSummary =
      resolvedRepos.length <= 2
        ? resolvedRepos.join(', ')
        : `${resolvedRepos[0]} +${resolvedRepos.length - 1}`;
    const resolvedTitle =
      title.trim() || `${t('bot.triggers.plugins.github.title', 'GitHub')} · ${repoTitleSummary}`;

    onSavingChange(true);
    try {
      const reply = await onDispatchTriggerAction({
        kind: 'upsert',
        payload: {
          ...(editDoc ? { triggerId: editDoc.id } : {}),
          title: resolvedTitle,
          enabled: editDoc ? editDoc.enabled : true,
          config: {
            pluginId: 'github',
            repoFullName: resolvedRepos[0]!,
            ...(resolvedRepos.length > 1 ? { repoFullNames: resolvedRepos } : {}),
            events,
            ...(labels.length > 0 ? { labels } : {}),
            excludeBots,
            pollIntervalSec: 60,
          },
          instruction: instruction.trim(),
          policy: {
            mode: policyMode,
            ...(policyMode === 'auto_delegate' && allowedRoles.length > 0
              ? { allowedRoleIds: allowedRoles }
              : {}),
            maxChildrenPerRun: 2,
            ...(deliveryTargets.length > 0 ? { deliveryTargets } : {}),
          },
        },
      });
      if (reply) {
        toast.success(
          editDoc
            ? t('common.saved', 'Saved')
            : t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', {
                title: resolvedTitle,
              })
        );
        onSaved();
      }
    } finally {
      onSavingChange(false);
    }
  };

  const suggestedRepoKeys = useMemo(
    () => new Set(suggestedRepos.map((candidate) => candidate.toLowerCase())),
    [suggestedRepos]
  );
  const customSelectedRepos = useMemo(
    () => selectedRepos.filter((entry) => !suggestedRepoKeys.has(entry.toLowerCase())),
    [selectedRepos, suggestedRepoKeys]
  );

  return (
    <>
      <div {...stylex.props(styles.bodyScroll)}>
        <div {...stylex.props(styles.formStack)}>
          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.github.reposLabel', 'GitHub Repositories')}
            </span>
            <span {...stylex.props(styles.fieldHint)}>
              {t(
                'bot.triggers.github.reposHint',
                'Select one or more repositories to watch with the same instruction and forwarding targets.'
              )}
            </span>
            {suggestedRepos.length > 0 || customSelectedRepos.length > 0 ? (
              <div {...stylex.props(styles.chipRow)}>
                {suggestedRepos.map((candidate) => {
                  const active = selectedRepos.some(
                    (entry) => entry.toLowerCase() === candidate.toLowerCase()
                  );
                  return (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => toggleRepo(candidate)}
                      {...stylex.props(styles.selectChip, active && styles.selectChipActive)}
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
                    {...stylex.props(styles.selectChip, styles.selectChipActive)}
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

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.github.eventsLabel', 'Events to Monitor')}
            </span>
            <div {...stylex.props(styles.chipRow)}>
              {GITHUB_TRIGGER_EVENT_KINDS.map((kind) => {
                const activeEvent = events.includes(kind);
                return (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => toggleEvent(kind)}
                    {...stylex.props(styles.selectChip, activeEvent && styles.selectChipActive)}
                  >
                    {activeEvent ? <Check size={12} /> : null}
                    {eventLabels[kind]}
                  </button>
                );
              })}
            </div>
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.titleLabel', 'Connector Name (Optional)')}
            </span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={
                selectedRepos.length === 1
                  ? `GitHub · ${selectedRepos[0]}`
                  : selectedRepos.length > 1
                    ? `GitHub · ${selectedRepos[0]} +${selectedRepos.length - 1}`
                    : 'GitHub Issue Monitor'
              }
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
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
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.triggers.github.excludeBots', 'Ignore Bot Accounts')}
              </span>
              <span {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.triggers.github.excludeBotsHint',
                  'Skips noisy automated comments and PRs from dependabot, github-actions, etc.'
                )}
              </span>
            </div>
            <Switch checked={excludeBots} onCheckedChange={(checked) => setExcludeBots(checked)} />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.instructionLabel', 'Assistant Instruction')}
            </span>
            <div {...stylex.props(styles.chipRow)}>
              <button
                type="button"
                onClick={() =>
                  setInstruction(
                    t(
                      'bot.triggers.github.tplSummarizeIssue',
                      'Summarize each new Issue concisely (problem, impact area, urgency) and ask if I want to spin up a child conversation.'
                    )
                  )
                }
                {...stylex.props(styles.templateChip)}
              >
                {t('bot.triggers.github.tplChipIssue', 'Summarize new Issues')}
              </button>
              <button
                type="button"
                onClick={() =>
                  setInstruction(
                    t(
                      'bot.triggers.github.tplCiFail',
                      'When CI fails, summarize the failing workflow and likely cause, and offer a one-click action to investigate.'
                    )
                  )
                }
                {...stylex.props(styles.templateChip)}
              >
                {t('bot.triggers.github.tplChipCi', 'Triage CI failures')}
              </button>
              <button
                type="button"
                onClick={() =>
                  setInstruction(
                    t(
                      'bot.triggers.github.tplPrReview',
                      'Summarize newly opened or review-requested Pull Requests with key changes and risk areas.'
                    )
                  )
                }
                {...stylex.props(styles.templateChip)}
              >
                {t('bot.triggers.github.tplChipPr', 'Summarize PR reviews')}
              </button>
            </div>
            <Textarea
              rows={3}
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
            />
          </div>

          {renderPermissionModeCards(policyMode, setPolicyMode)}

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
          />
        </div>
      </div>

      <div {...stylex.props(styles.footerBar)}>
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

function WebhookConnectorForm({
  editDoc,
  roles,
  connections,
  knownGroups,
  saving,
  onSavingChange,
  onDispatchTriggerAction,
  onSaved,
  onCancel,
  renderPermissionModeCards,
}: ConnectorPluginFormProps) {
  const { t } = useTranslation();
  const parsed = useMemo(
    () => (editDoc ? parseConnectorTriggerConfig(editDoc.configJson) : null),
    [editDoc]
  );

  const [title, setTitle] = useState(() => editDoc?.title ?? '');
  const [sourceLabel, setSourceLabel] = useState(() =>
    parsed?.pluginId === 'webhook' ? (parsed.sourceLabel ?? '') : ''
  );
  const [eventFilterInput, setEventFilterInput] = useState(() =>
    parsed?.pluginId === 'webhook' && parsed.eventFilter ? parsed.eventFilter.join(', ') : ''
  );
  const [instruction, setInstruction] = useState(() =>
    editDoc
      ? editDoc.instruction
      : t(
          'bot.triggers.webhook.defaultInstruction',
          'When incoming webhook events arrive, summarize the key facts and escalate with a decision card if action is needed.'
        )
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

  const handleSave = async () => {
    if (!instruction.trim()) {
      toast.error(t('bot.triggers.requireInstruction', 'Describe what the assistant should do.'));
      return;
    }
    const cleanSource = sourceLabel.trim();
    const eventFilter = eventFilterInput
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const resolvedTitle =
      title.trim() ||
      (cleanSource
        ? `${t('bot.triggers.plugins.webhook.title', 'Webhook')} · ${cleanSource}`
        : t('bot.triggers.plugins.webhook.title', 'Webhook'));

    onSavingChange(true);
    try {
      const reply = await onDispatchTriggerAction({
        kind: 'upsert',
        payload: {
          ...(editDoc ? { triggerId: editDoc.id } : {}),
          title: resolvedTitle,
          enabled: editDoc ? editDoc.enabled : true,
          config: {
            pluginId: 'webhook',
            ...(cleanSource ? { sourceLabel: cleanSource } : {}),
            ...(eventFilter.length > 0 ? { eventFilter } : {}),
          },
          instruction: instruction.trim(),
          policy: {
            mode: policyMode,
            ...(policyMode === 'auto_delegate' && allowedRoles.length > 0
              ? { allowedRoleIds: allowedRoles }
              : {}),
            maxChildrenPerRun: 2,
            ...(deliveryTargets.length > 0 ? { deliveryTargets } : {}),
          },
        },
      });
      if (reply) {
        toast.success(
          editDoc
            ? t('common.saved', 'Saved')
            : t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', {
                title: resolvedTitle,
              })
        );
        onSaved();
      }
    } finally {
      onSavingChange(false);
    }
  };

  return (
    <>
      <div {...stylex.props(styles.bodyScroll)}>
        <div {...stylex.props(styles.formStack)}>
          {editDoc ? (
            <div {...stylex.props(styles.fieldBlock)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.triggers.webhook.triggerIdLabel', 'Trigger ID (for push ingestion)')}
              </span>
              <Input value={editDoc.id} readOnly />
            </div>
          ) : null}

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.webhook.sourceLabel', 'Source Name (Optional)')}
            </span>
            <Input
              value={sourceLabel}
              onChange={(event) => setSourceLabel(event.target.value)}
              placeholder={t(
                'bot.triggers.webhook.sourcePlaceholder',
                'e.g. Sentry, CI, Linear, Internal Script'
              )}
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.webhook.eventFilterLabel', 'Event Kind Filter (Optional)')}
            </span>
            <Input
              value={eventFilterInput}
              onChange={(event) => setEventFilterInput(event.target.value)}
              placeholder={t(
                'bot.triggers.webhook.eventFilterPlaceholder',
                'e.g. alert.*, deploy.failed (leave empty for all)'
              )}
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.titleLabel', 'Connector Name (Optional)')}
            </span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={sourceLabel.trim() ? `Webhook · ${sourceLabel.trim()}` : 'Webhook'}
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.instructionLabel', 'Assistant Instruction')}
            </span>
            <Textarea
              rows={3}
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
            />
          </div>

          {renderPermissionModeCards(policyMode, setPolicyMode)}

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
          />
        </div>
      </div>

      <div {...stylex.props(styles.footerBar)}>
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

function ScheduleConnectorForm({
  editDoc,
  roles,
  connections,
  knownGroups,
  machineTimeZone,
  saving,
  onSavingChange,
  onDispatchTriggerAction,
  onSaved,
  onCancel,
  renderPermissionModeCards,
}: ConnectorPluginFormProps) {
  const { t } = useTranslation();
  const stableNow = useStableNow();
  const parsed = useMemo(
    () => (editDoc ? parseConnectorTriggerConfig(editDoc.configJson) : null),
    [editDoc]
  );
  const existingTrigger = parsed?.pluginId === 'schedule' ? parsed.trigger : undefined;

  const [title, setTitle] = useState(() => editDoc?.title ?? '');
  const [recurrence, setRecurrence] = useState<ScheduleRecurrence>(() =>
    existingTrigger && isTimedScheduleTrigger(existingTrigger)
      ? triggerToRecurrence(existingTrigger)
      : defaultScheduleRecurrence(machineTimeZone)
  );
  const [prompt, setPrompt] = useState(() =>
    editDoc
      ? editDoc.instruction
      : t(
          'bot.triggers.schedule.defaultPrompt',
          'Review current project tasks and open pull requests, and send me a concise progress summary.'
        )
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

  const handleSave = async () => {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      toast.error(t('bot.triggers.requireInstruction', 'Describe what the assistant should do.'));
      return;
    }
    const resolvedTitle =
      title.trim() || t('bot.triggers.schedule.defaultTitle', 'Scheduled Check-in');
    const now = getServerNow();
    let trigger;
    try {
      trigger = applyScheduleRecurrence(
        withScheduleRecurrenceTimeZone(recurrence, machineTimeZone),
        now,
        existingTrigger
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return;
    }

    onSavingChange(true);
    try {
      const reply = await onDispatchTriggerAction({
        kind: 'upsert',
        payload: {
          ...(editDoc ? { triggerId: editDoc.id } : {}),
          title: resolvedTitle,
          enabled: editDoc ? editDoc.enabled : true,
          config: {
            pluginId: 'schedule',
            trigger,
          },
          instruction: cleanPrompt,
          policy: {
            mode: policyMode,
            ...(policyMode === 'auto_delegate' && allowedRoles.length > 0
              ? { allowedRoleIds: allowedRoles }
              : {}),
            maxChildrenPerRun: 2,
            ...(deliveryTargets.length > 0 ? { deliveryTargets } : {}),
          },
        },
      });
      if (reply) {
        toast.success(
          editDoc
            ? t('common.saved', 'Saved')
            : t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', {
                title: resolvedTitle,
              })
        );
        onSaved();
      }
    } finally {
      onSavingChange(false);
    }
  };

  return (
    <>
      <div {...stylex.props(styles.bodyScroll)}>
        <div {...stylex.props(styles.formStack)}>
          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.titleLabel', 'Connector Name (Optional)')}
            </span>
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t('bot.triggers.schedule.defaultTitle', 'Scheduled Check-in')}
            />
          </div>

          <div {...stylex.props(styles.recurrenceBox)}>
            <ScheduleRecurrenceEditor
              value={recurrence}
              onChange={setRecurrence}
              now={stableNow.getTime()}
              timeZone={machineTimeZone}
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>
              {t('bot.triggers.instructionLabel', 'Assistant Instruction')}
            </span>
            <Textarea rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
          </div>

          {renderPermissionModeCards(policyMode, setPolicyMode)}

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
          />
        </div>
      </div>

      <div {...stylex.props(styles.footerBar)}>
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
    supportsEdit: true,
    Form: GitHubConnectorForm,
  },
  webhook: {
    newTitleKey: 'bot.triggers.webhook.newTitle',
    defaultNewTitle: 'Add Webhook Connector',
    editTitleKey: 'bot.triggers.webhook.editTitle',
    defaultEditTitle: 'Edit Webhook Connector',
    supportsEdit: true,
    Form: WebhookConnectorForm,
  },
  schedule: {
    newTitleKey: 'bot.triggers.schedule.newTitle',
    defaultNewTitle: 'Add Schedule Connector',
    editTitleKey: 'bot.triggers.schedule.editTitle',
    defaultEditTitle: 'Edit Schedule Connector',
    supportsEdit: true,
    Form: ScheduleConnectorForm,
  },
};

/**
 * Pluggable UI registry for persistent bidirectional Connection connectors
 * (Feishu, Slack, Telegram, Discord, etc.), keyed by `ConnectorPluginId`.
 */
const CONNECTION_PLUGIN_UI_REGISTRY: Partial<
  Record<ConnectorPluginId, ConnectionPluginUiDefinition>
> = {
  feishu: feishuConnectionUiPlugin,
};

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
  const effectiveBotId = botId ?? resolvedBot?.id;
  const flockTriggers = useWorkspaceBotTriggers(effectiveBotId);
  const flockConnections = useWorkspaceBotConnections(effectiveBotId);
  const coordinatorSession = useAtomValue(
    sessionMetaAtomFamily(getSessionRoomId(coordinatorSessionId))
  ) as SessionMeta | undefined;
  const { roles } = useWorkspaceAgentRoles();
  const machines = useAtomValue(getMachineMetaMapAtom);
  const { doc: coordinatorDoc } = useSessionDoc(coordinatorSessionId, { syncEnabled: false });
  const schedules = useSchedules();

  const [view, setView] = useState<PanelView>({ kind: 'list' });
  const [connectorsStatus, setConnectorsStatus] = useState<BotConnectorStatusSummary | null>(null);
  const [lastCheckAtByTriggerId, setLastCheckAtByTriggerId] = useState<Record<string, number>>({});
  const [daemonConnections, setDaemonConnections] = useState<BotConnectionDoc[] | null>(null);
  const [connectionRuntimeById, setConnectionRuntimeById] = useState<
    Record<string, BotConnectionRuntimeStatus>
  >({});
  const [pendingPairings, setPendingPairings] = useState<BotConnectionPendingPairing[]>([]);
  const [channelContexts, setChannelContexts] = useState<BotChannelContextSummary[]>([]);
  const [knownGroups, setKnownGroups] = useState<BotConnectionGroupSummary[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const effectiveMachineId = (machineId ?? coordinatorSession?.machineId) as MachineId | undefined;
  const targetMachine = effectiveMachineId ? machines.get(effectiveMachineId) : undefined;
  const machineTimeZone = targetMachine?.timeZone ?? getDeviceTimeZone();
  const machineDisplayName = targetMachine?.name?.trim() || effectiveMachineId || 'Local';

  const mountedConnections = useMemo(() => {
    const merged = new Map<string, BotConnectionDoc>();
    for (const conn of Object.values(flockConnections)) {
      if (
        daemonConnections !== null &&
        effectiveMachineId &&
        conn.machineId === effectiveMachineId
      ) {
        continue;
      }
      merged.set(conn.id, conn);
    }
    if (daemonConnections !== null) {
      for (const conn of daemonConnections) {
        merged.set(conn.id, conn);
      }
    }
    return [...merged.values()].sort(
      (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id)
    );
  }, [daemonConnections, effectiveMachineId, flockConnections]);

  useEffect(() => {
    setView({ kind: 'list' });
    setLastCheckAtByTriggerId({});
    setDaemonConnections(null);
    setConnectionRuntimeById({});
    setPendingPairings([]);
    setChannelContexts([]);
    setKnownGroups([]);
  }, [coordinatorSessionId]);

  const mountedItems = useMemo<UnifiedMountedItem[]>(() => {
    const legacyTriggers = normalizeBotTriggersMap(coordinatorDoc.triggers);
    const triggersMap =
      Object.keys(flockTriggers).length > 0
        ? { ...legacyTriggers, ...flockTriggers }
        : legacyTriggers;
    const runtimeByScheduleId = new Map<string, ScheduleRuntimeRow>();
    for (const rt of schedules.runtimes) {
      if (!runtimeByScheduleId.has(rt.scheduleId)) {
        runtimeByScheduleId.set(rt.scheduleId, rt);
      }
    }

    const items: UnifiedMountedItem[] = [];
    for (const doc of Object.values(triggersMap)) {
      if (doc.id.startsWith('sched:')) continue;
      const liveCheckAt = Math.max(doc.lastCheckAt ?? 0, lastCheckAtByTriggerId[doc.id] ?? 0);
      const parsedConfig =
        doc.pluginId === 'schedule' ? parseConnectorTriggerConfig(doc.configJson) : null;
      const localizedSummary =
        parsedConfig?.pluginId === 'schedule'
          ? describeTrigger(parsedConfig.trigger, t, i18n.language)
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
      const policyDoc = triggersMap[schedulePolicyTriggerId(row.scheduleId)];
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
    coordinatorDoc.triggers,
    coordinatorSessionId,
    flockTriggers,
    i18n.language,
    lastCheckAtByTriggerId,
    schedules.rows,
    schedules.runtimes,
    t,
  ]);

  const dispatchTriggerAction = useCallback(
    async (action: BotTriggerAction): Promise<SessionBotTriggersResponse | null> => {
      if (!workspaceId || !effectiveMachineId) {
        toast.error(t('bot.triggers.daemonUnavailable', 'Local daemon unavailable'));
        return null;
      }
      const res = await sendLocalSessionControl({
        type: 'session/bot-triggers',
        machineId: effectiveMachineId,
        workspaceId: workspaceId as WorkspaceId,
        sessionId: coordinatorSessionId,
        action,
      });
      const errorTitle =
        action.kind === 'connection_pair_confirm'
          ? t('bot.triggers.feishu.pairingFailed', 'Pairing failed')
          : t('bot.triggers.saveError', 'Failed to save connector');
      if (!res.ok) {
        toast.error(errorTitle, {
          description: res.error,
        });
        return null;
      }
      const reply = res.responses.find(
        (item): item is SessionBotTriggersResponse => item.type === 'session/bot-triggers_response'
      );
      if (!reply?.ok) {
        toast.error(errorTitle, {
          description: reply?.error,
        });
        return null;
      }
      if (reply.connectors) {
        setConnectorsStatus(reply.connectors);
      }
      if (reply.lastCheckAtByTriggerId) {
        setLastCheckAtByTriggerId((prev) => ({ ...prev, ...reply.lastCheckAtByTriggerId }));
      }
      if (reply.connections) {
        setDaemonConnections(reply.connections);
      }
      if (reply.connectionRuntimeById) {
        setConnectionRuntimeById(reply.connectionRuntimeById);
      }
      if (reply.pendingPairings) {
        setPendingPairings(reply.pendingPairings);
      }
      if (reply.channelContexts) {
        setChannelContexts(reply.channelContexts);
      }
      if (reply.knownGroups) {
        setKnownGroups(reply.knownGroups);
      }
      return reply;
    },
    [coordinatorSessionId, effectiveMachineId, t, workspaceId]
  );

  const refreshStatus = useCallback(async () => {
    if (!workspaceId || !effectiveMachineId) return;
    try {
      const res = await sendLocalSessionControl({
        type: 'session/bot-triggers',
        machineId: effectiveMachineId,
        workspaceId: workspaceId as WorkspaceId,
        sessionId: coordinatorSessionId,
        action: { kind: 'status' },
      });
      if (!res.ok || !Array.isArray(res.responses)) return;
      const reply = res.responses.find(
        (item): item is SessionBotTriggersResponse => item.type === 'session/bot-triggers_response'
      );
      if (reply?.connectors) setConnectorsStatus(reply.connectors);
      if (reply?.lastCheckAtByTriggerId) setLastCheckAtByTriggerId(reply.lastCheckAtByTriggerId);
      if (reply?.connections) setDaemonConnections(reply.connections);
      if (reply?.connectionRuntimeById) setConnectionRuntimeById(reply.connectionRuntimeById);
      if (reply?.pendingPairings) setPendingPairings(reply.pendingPairings);
      if (reply?.channelContexts) setChannelContexts(reply.channelContexts);
      if (reply?.knownGroups) setKnownGroups(reply.knownGroups);
    } catch {
      // Ignore transient daemon status poll failures.
    }
  }, [coordinatorSessionId, effectiveMachineId, workspaceId]);

  useEffect(() => {
    if (!active || !workspaceId || !effectiveMachineId) return;
    void refreshStatus();
  }, [active, effectiveMachineId, refreshStatus, workspaceId]);

  // While the user is on the Feishu detail screen waiting for WS connect or owner pairing,
  // refresh status every 4s so incoming pairing notices and live WS state appear automatically.
  const viewedConnection =
    view.kind === 'connection_detail'
      ? mountedConnections.find((c) => c.id === view.connectionId)
      : undefined;
  const viewedConnectionState = viewedConnection
    ? connectionRuntimeById[viewedConnection.id]?.state
    : undefined;
  const shouldPollConnectionDetail =
    active &&
    view.kind === 'connection_detail' &&
    Boolean(viewedConnection) &&
    (viewedConnection!.boundIdentities.length === 0 ||
      viewedConnectionState === 'connecting' ||
      viewedConnectionState === 'reconnecting');

  useEffect(() => {
    if (!shouldPollConnectionDetail) return;
    const timer = setInterval(() => {
      void refreshStatus();
    }, 4_000);
    return () => clearInterval(timer);
  }, [refreshStatus, shouldPollConnectionDetail]);

  const handleSelectPlugin = (plugin: ConnectorPluginManifest) => {
    if (plugin.status !== 'available') return;
    if (CONNECTION_PLUGIN_UI_REGISTRY[plugin.id]) {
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

  const handleToggleItem = async (item: UnifiedMountedItem) => {
    setBusyId(item.id);
    try {
      if (item.kind === 'connector') {
        await dispatchTriggerAction({
          kind: 'toggle',
          triggerId: item.id,
          enabled: !item.enabled,
        });
      } else if (runtime && currentUserId) {
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        });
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
    } finally {
      setBusyId(null);
    }
  };

  const handleFlipPolicy = async (item: UnifiedMountedItem) => {
    const nextMode: BotTriggerPolicyMode =
      item.policyMode === 'auto_delegate' ? 'summarize_and_notify' : 'auto_delegate';
    setBusyId(item.id);
    try {
      await dispatchTriggerAction({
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
            ? { deliveryTargets: item.doc.deliveryTargets }
            : {}),
        },
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (item: UnifiedMountedItem) => {
    setBusyId(item.id);
    try {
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
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        });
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
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteItem = async (item: UnifiedMountedItem) => {
    setBusyId(item.id);
    try {
      if (item.kind === 'connector') {
        await dispatchTriggerAction({ kind: 'delete', triggerId: item.id });
      } else if (runtime && currentUserId) {
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        });
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.delete(item.scheduleId, currentUserId, getServerNow())
        );
        await dispatchTriggerAction({ kind: 'delete', triggerId: item.id });
      }
    } finally {
      setBusyId(null);
    }
  };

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
      const manifest = CONNECTOR_MANIFEST_BY_ID.get(item.pluginId);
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
    [connectorsStatus?.plugins, i18n.language, stableNow, t]
  );

  const renderPermissionModeCards = useCallback(
    (selected: BotTriggerPolicyMode, onSelect: (next: BotTriggerPolicyMode) => void) => (
      <div {...stylex.props(styles.fieldBlock)}>
        <span {...stylex.props(styles.fieldLabel)}>
          {t('bot.triggers.policy.label', 'Execution & Delegation Policy')}
        </span>
        <div {...stylex.props(styles.modeGrid)}>
          <button
            type="button"
            onClick={() => onSelect('summarize_and_notify')}
            {...stylex.props(
              styles.modeCard,
              selected === 'summarize_and_notify' && styles.modeCardSelected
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
              selected === 'auto_delegate' && styles.modeCardSelected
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
    ),
    [t]
  );

  const renderPluginStatusBadge = (plugin: ConnectorPluginManifest) => {
    if (plugin.status === 'coming_soon') {
      return (
        <span {...stylex.props(styles.statusPill)}>
          {t('bot.triggers.status.comingSoon', 'Coming soon')}
        </span>
      );
    }
    const status = connectorsStatus?.plugins[plugin.id];
    if (CONNECTION_PLUGIN_UI_REGISTRY[plugin.id]) {
      const existingConn = mountedConnections.find((c) => c.pluginId === plugin.id);
      if (existingConn) {
        const liveState = connectionRuntimeById[existingConn.id]?.state;
        const isLive = existingConn.enabled && liveState === 'connected';
        return (
          <span
            {...stylex.props(
              styles.statusPill,
              isLive ? styles.statusPillSuccess : styles.statusPillWarn
            )}
          >
            {isLive
              ? t('bot.triggers.status.connected', 'Connected')
              : existingConn.enabled
                ? t('bot.triggers.feishu.stateConnecting', 'Connecting…')
                : t('bot.triggers.status.paused', 'Paused')}
          </span>
        );
      }
      return (
        <span {...stylex.props(styles.statusPill, styles.statusPillAccent)}>
          {t('bot.triggers.feishu.channelBadge', 'IM Channel')}
        </span>
      );
    }
    if (status?.status === 'builtin' || (!status && plugin.authKind === 'none')) {
      return (
        <span {...stylex.props(styles.statusPill, styles.statusPillSuccess)}>
          {t('bot.triggers.status.builtin', 'Built-in')}
        </span>
      );
    }
    if (!status) return null;
    if (status.status === 'connected' || status.status === 'local_cli') {
      return (
        <span {...stylex.props(styles.statusPill, styles.statusPillSuccess)}>
          {status.source === 'gh'
            ? t('bot.triggers.status.ghCli', 'GitHub CLI')
            : t('bot.triggers.status.connected', 'Connected')}
        </span>
      );
    }
    return (
      <span {...stylex.props(styles.statusPill, styles.statusPillWarn)}>
        {t('bot.triggers.status.needsAuth', 'Sign in required')}
      </span>
    );
  };

  const renderStatusPill = (status: ConnectorItemStatus) => {
    const toneStyle =
      status.tone === 'success'
        ? styles.statusPillSuccess
        : status.tone === 'accent'
          ? styles.statusPillAccent
          : status.tone === 'warning'
            ? styles.statusPillWarn
            : status.tone === 'danger'
              ? styles.statusPillDanger
              : undefined;
    return (
      <span data-connector-status-pill="" {...stylex.props(styles.statusPill, toneStyle)}>
        <span {...stylex.props(styles.statusDot)} aria-hidden="true" />
        {status.label}
      </span>
    );
  };

  const resolveConnectionStatus = (conn: BotConnectionDoc): ConnectorItemStatus => {
    if (!conn.enabled) {
      return { label: t('bot.triggers.status.paused', 'Paused'), tone: 'muted' };
    }
    const rt = connectionRuntimeById[conn.id];
    const effectiveError = rt?.lastError ?? conn.lastError;
    if (rt?.state === 'connected') {
      return { label: t('bot.triggers.status.connected', 'Connected'), tone: 'success' };
    }
    if (rt?.state === 'connecting') {
      return { label: t('bot.triggers.feishu.stateConnecting', 'Connecting…'), tone: 'warning' };
    }
    if (rt?.state === 'reconnecting') {
      return {
        label: t('bot.triggers.feishu.stateReconnecting', 'Reconnecting…'),
        tone: 'warning',
        ...(effectiveError ? { detail: effectiveError } : {}),
      };
    }
    if (rt?.state === 'error' || effectiveError) {
      return {
        label: t('bot.triggers.status.error', 'Error'),
        tone: 'danger',
        ...(effectiveError ? { detail: effectiveError } : {}),
      };
    }
    return {
      label: t('bot.triggers.feishu.stateDisconnected', 'Disconnected'),
      tone: 'muted',
    };
  };

  const activePluginUi =
    view.kind === 'plugin' ? CONNECTOR_PLUGIN_UI_REGISTRY[view.pluginId] : undefined;
  const activeConnectionConnectUi =
    view.kind === 'connection_connect' ? CONNECTION_PLUGIN_UI_REGISTRY[view.pluginId] : undefined;
  const viewedConnectionUi = viewedConnection
    ? CONNECTION_PLUGIN_UI_REGISTRY[viewedConnection.pluginId]
    : undefined;
  const viewedConnectionManifest = viewedConnection
    ? CONNECTOR_MANIFEST_BY_ID.get(viewedConnection.pluginId)
    : undefined;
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
              {...stylex.props(styles.backBtn)}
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
              <span {...stylex.props(styles.titleMain)}>
                {view.kind === 'catalog'
                  ? t('bot.triggers.addConnector', 'Add Connector')
                  : view.kind === 'connection_connect' && activeConnectionConnectUi
                    ? view.existingConnection
                      ? t(
                          activeConnectionConnectUi.editTitleKey,
                          activeConnectionConnectUi.defaultEditTitle
                        )
                      : t(
                          activeConnectionConnectUi.connectTitleKey,
                          activeConnectionConnectUi.defaultConnectTitle
                        )
                    : view.kind === 'connection_detail'
                      ? viewedConnection?.title ||
                        (viewedConnectionManifest
                          ? t(
                              viewedConnectionManifest.titleKey,
                              viewedConnectionManifest.defaultTitle
                            )
                          : t('bot.triggers.addConnector', 'Add Connector'))
                      : view.kind === 'plugin' && activePluginUi
                        ? view.editDoc && activePluginUi.editTitleKey
                          ? t(activePluginUi.editTitleKey, activePluginUi.defaultEditTitle ?? '')
                          : t(activePluginUi.newTitleKey, activePluginUi.defaultNewTitle)
                        : t('bot.triggers.addConnector', 'Add Connector')}
              </span>
              <span {...stylex.props(styles.titleSub)}>
                {view.kind === 'catalog'
                  ? t(
                      'bot.triggers.hubSubtitle',
                      'Connect IM channels, schedules, and external event sources to your Bot.'
                    )
                  : view.kind === 'connection_connect' && activeConnectionConnectUi
                    ? t(
                        activeConnectionConnectUi.connectSubtitleKey,
                        activeConnectionConnectUi.defaultConnectSubtitle
                      )
                    : view.kind === 'connection_detail' && viewedConnectionUi
                      ? t(
                          viewedConnectionUi.detailSubtitleKey,
                          viewedConnectionUi.defaultDetailSubtitle
                        )
                      : t(
                          'bot.triggers.formSubtitle',
                          'Configure connector rules, assistant instructions, and child-session delegation policy.'
                        )}
              </span>
            </div>
          )}
        </div>

        {view.kind === 'list' ? (
          <button
            type="button"
            onClick={() => setView({ kind: 'catalog' })}
            data-coordinator-add-connector=""
            {...stylex.props(styles.addHeaderBtn)}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{t('bot.triggers.addConnector', 'Add Connector')}</span>
          </button>
        ) : null}
      </div>

      {view.kind === 'connection_connect' && activeConnectionConnectUi ? (
        <activeConnectionConnectUi.ConnectForm
          botName={resolvedBot?.name || 'Bot'}
          existingConnection={
            view.existingConnection ?? mountedConnections.find((c) => c.pluginId === view.pluginId)
          }
          saving={saving}
          onSavingChange={setSaving}
          onDispatchAction={dispatchTriggerAction}
          onConnected={(connectionId) => setView({ kind: 'connection_detail', connectionId })}
          onCancel={handleBack}
        />
      ) : view.kind === 'connection_detail' && viewedConnection && viewedConnectionUi ? (
        <viewedConnectionUi.DetailView
          connection={viewedConnection}
          providerLabel={
            viewedConnectionManifest
              ? t(viewedConnectionManifest.titleKey, viewedConnectionManifest.defaultTitle)
              : viewedConnection.pluginId
          }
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
          renderPermissionModeCards={renderPermissionModeCards}
        />
      ) : (
        <div {...stylex.props(styles.bodyScroll)}>
          {view.kind === 'list' ? (
            totalMountedCount === 0 ? (
              <div {...stylex.props(styles.emptyBox)}>
                <span {...stylex.props(styles.emptyIconTile)}>
                  <Plug size={18} />
                </span>
                <p {...stylex.props(styles.emptyText)}>
                  {t(
                    'bot.triggers.emptyMounted',
                    'No connectors added yet. Click "Add Connector" to connect Feishu, schedules, GitHub, or other sources.'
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
                {mountedConnections.map((conn) => {
                  const isBusy = busyId === conn.id;
                  const status = resolveConnectionStatus(conn);
                  const connPending = pendingPairings.filter((p) => p.connectionId === conn.id);
                  const connContexts = channelContexts.filter((c) => c.connectionId === conn.id);
                  const isPaired = conn.boundIdentities.length > 0;
                  return (
                    <div
                      key={conn.id}
                      data-testid={`mounted-connection-${conn.id}`}
                      {...stylex.props(
                        styles.connectorCard,
                        !conn.enabled && styles.connectorCardPaused
                      )}
                    >
                      <div {...stylex.props(styles.connectorTopRow)}>
                        <div {...stylex.props(styles.connectorIdentity)}>
                          <span {...stylex.props(styles.logoTile, styles.logoTileSmall)}>
                            <ConnectorBrandLogo pluginId={conn.pluginId} size={17} />
                          </span>
                          <div {...stylex.props(styles.connectorText)}>
                            <div {...stylex.props(styles.connectorTitleRow)}>
                              <span {...stylex.props(styles.connectorTitle)}>{conn.title}</span>
                              {renderStatusPill(status)}
                            </div>
                            <span {...stylex.props(styles.connectorSummary)}>
                              {[conn.remoteBotName, conn.accountLabel]
                                .filter(Boolean)
                                .join(' · ') || conn.pluginId}
                            </span>
                            <div {...stylex.props(styles.connectorMetaRow)}>
                              <span>
                                {isPaired
                                  ? t(
                                      'bot.triggers.feishu.pairedSummary',
                                      'Owner bound ({{count}})',
                                      {
                                        count: conn.boundIdentities.length,
                                      }
                                    )
                                  : connPending.length > 0
                                    ? t(
                                        'bot.triggers.feishu.pendingPairingSummary',
                                        'Pairing code waiting confirmation'
                                      )
                                    : t(
                                        'bot.triggers.feishu.unpairedSummary',
                                        'Not paired yet — click to bind owner'
                                      )}
                                {connContexts.length > 0
                                  ? ` · ${t('bot.triggers.feishu.chatCount', '{{count}} chat(s)', {
                                      count: connContexts.length,
                                    })}`
                                  : ''}
                              </span>
                            </div>
                            {status.detail ? (
                              <span {...stylex.props(styles.connectorError)}>
                                <AlertCircle size={11} />
                                {status.detail}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        <Switch
                          checked={conn.enabled}
                          disabled={isBusy}
                          onCheckedChange={async (checked) => {
                            setBusyId(conn.id);
                            try {
                              await dispatchTriggerAction({
                                kind: 'connection_toggle',
                                connectionId: conn.id,
                                enabled: checked,
                              });
                            } finally {
                              setBusyId(null);
                            }
                          }}
                          aria-label={conn.title}
                        />
                      </div>

                      <div {...stylex.props(styles.connectorFooter)}>
                        <button
                          type="button"
                          onClick={() =>
                            setView({ kind: 'connection_detail', connectionId: conn.id })
                          }
                          data-testid={`manage-connection-${conn.id}`}
                          {...stylex.props(
                            styles.policyChip,
                            isPaired && styles.policyChipDelegate
                          )}
                        >
                          {isPaired ? <MessageSquare size={11} /> : <KeyRound size={11} />}
                          {isPaired
                            ? t('bot.triggers.feishu.manageChannel', 'Channel & Pairing')
                            : t('bot.triggers.feishu.pairNow', 'Bind Owner')}
                        </button>

                        <div {...stylex.props(styles.connectorActions)}>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              setView({ kind: 'connection_detail', connectionId: conn.id })
                            }
                            title={t('bot.triggers.feishu.manageChannel', 'Channel & Pairing')}
                            {...stylex.props(styles.iconActionBtn)}
                          >
                            <Settings2 size={13} />
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={async () => {
                              setBusyId(conn.id);
                              try {
                                await dispatchTriggerAction({
                                  kind: 'connection_delete',
                                  connectionId: conn.id,
                                });
                              } finally {
                                setBusyId(null);
                              }
                            }}
                            title={t('bot.triggers.feishu.disconnect', 'Disconnect')}
                            {...stylex.props(styles.iconActionBtn, styles.iconActionDanger)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {mountedItems.map((item) => {
                  const isBusy = busyId === item.id;
                  const isDelegate = item.policyMode === 'auto_delegate';
                  const status = resolveItemStatus(item);
                  const manifest = CONNECTOR_MANIFEST_BY_ID.get(item.pluginId);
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
                        t('bot.triggers.delivery.cardMeta', 'Forwards to {{targets}}', {
                          targets: targetLabels.join(', '),
                        })
                      );
                    }
                  }
                  return (
                    <div
                      key={item.id}
                      data-testid={`mounted-connector-${item.id}`}
                      {...stylex.props(
                        styles.connectorCard,
                        !item.enabled && styles.connectorCardPaused
                      )}
                    >
                      <div {...stylex.props(styles.connectorTopRow)}>
                        <div {...stylex.props(styles.connectorIdentity)}>
                          <span {...stylex.props(styles.logoTile, styles.logoTileSmall)}>
                            <ConnectorBrandLogo pluginId={item.pluginId} size={17} />
                          </span>
                          <div {...stylex.props(styles.connectorText)}>
                            <div {...stylex.props(styles.connectorTitleRow)}>
                              <span {...stylex.props(styles.connectorTitle)}>{item.title}</span>
                              {renderStatusPill(status)}
                            </div>
                            <span {...stylex.props(styles.connectorSummary)}>{item.summary}</span>
                            {metaParts.length > 0 ? (
                              <div {...stylex.props(styles.connectorMetaRow)}>
                                <span>{metaParts.join(' · ')}</span>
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

                        <Switch
                          checked={item.enabled}
                          disabled={isBusy}
                          onCheckedChange={() => void handleToggleItem(item)}
                          aria-label={item.title}
                        />
                      </div>

                      <div {...stylex.props(styles.connectorFooter)}>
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
                            isDelegate && styles.policyChipDelegate
                          )}
                        >
                          {isDelegate ? <Sparkles size={11} /> : <Bell size={11} />}
                          {isDelegate
                            ? t('bot.triggers.policy.badgeDelegate', 'Auto-delegate')
                            : t('bot.triggers.policy.badgeNotify', 'Notify only')}
                        </button>

                        <div {...stylex.props(styles.connectorActions)}>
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
                              {...stylex.props(styles.iconActionBtn)}
                            >
                              {item.pluginId === 'schedule' ? (
                                <Play size={13} />
                              ) : (
                                <RefreshCw size={13} />
                              )}
                            </button>
                          ) : null}

                          {item.kind === 'connector' && pluginUi?.supportsEdit ? (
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
                              {...stylex.props(styles.iconActionBtn)}
                            >
                              <Pencil size={13} />
                            </button>
                          ) : null}

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDeleteItem(item)}
                            title={t('common.delete', 'Delete')}
                            {...stylex.props(styles.iconActionBtn, styles.iconActionDanger)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            <div {...stylex.props(styles.catalogList)} data-testid="connector-plugin-grid">
              {CONNECTOR_PLUGIN_CATALOG.map((plugin) => {
                const available =
                  plugin.status === 'available' &&
                  Boolean(
                    CONNECTION_PLUGIN_UI_REGISTRY[plugin.id] ||
                    CONNECTOR_PLUGIN_UI_REGISTRY[plugin.id]
                  );
                return (
                  <button
                    key={plugin.id}
                    type="button"
                    disabled={!available}
                    data-connector-card={plugin.id}
                    onClick={() => handleSelectPlugin(plugin)}
                    {...stylex.props(styles.pluginCard, !available && styles.pluginCardDisabled)}
                  >
                    <div {...stylex.props(styles.pluginCardTop)}>
                      <span {...stylex.props(styles.logoTile)}>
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

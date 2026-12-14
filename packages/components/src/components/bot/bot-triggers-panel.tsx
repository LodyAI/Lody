import * as stylex from '@stylexjs/stylex';
import {
  CONNECTOR_PLUGIN_CATALOG,
  GITHUB_TRIGGER_EVENT_KINDS,
  applyScheduleRecurrence,
  defaultScheduleRecurrence,
  getDeviceTimeZone,
  getServerNow,
  getSessionRoomId,
  normalizeBotTriggersMap,
  parseConnectorTriggerConfig,
  resolveSessionConversationConfig,
  schedulePolicyTriggerId,
  withScheduleRecurrenceTimeZone,
  type BotId,
  type ConnectorPluginId,
  type ConnectorPluginManifest,
  type ConnectorPluginStatus,
  type BotConnectorStatusSummary,
  type BotTriggerAction,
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
import { readSessionHistoryMetadata } from '@lody/shared/session-data';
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
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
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
import { currentWorkspaceIdAtom, userAtom } from '@/atoms';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  describeScheduleState,
  describeTrigger,
  scheduleRowTimeZone,
} from '@/components/schedules/schedule-format';
import { resolveScheduleProposalTarget } from '@/components/schedules/schedule-proposal-target';
import { ScheduleRecurrenceEditor } from '@/components/schedules/schedule-recurrence-editor';
import { useSchedules } from '@/hooks/use-schedules';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useStableNow } from '@/hooks/use-stable-now';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import { useWorkspaceBotById, useWorkspaceBotTriggers } from '@/hooks/use-workspace-bots-catalog';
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
  | { kind: 'plugin'; pluginId: ConnectorPluginId; editDoc?: BotTriggerDoc };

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

type ScheduleSaveDraft = {
  readonly title: string;
  readonly recurrence: ScheduleRecurrence;
  readonly prompt: string;
  readonly policyMode: BotTriggerPolicyMode;
};

interface ConnectorPluginFormProps {
  readonly editDoc?: BotTriggerDoc;
  readonly pluginStatus?: ConnectorPluginStatus;
  readonly roles: readonly RoleOption[];
  readonly machineTimeZone: string;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onDispatchTriggerAction: (
    action: BotTriggerAction
  ) => Promise<SessionBotTriggersResponse | null>;
  readonly onSaveSchedule: (draft: ScheduleSaveDraft) => Promise<boolean>;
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

function GitHubConnectorForm({
  editDoc,
  pluginStatus,
  roles,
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
  const [repo, setRepo] = useState(() =>
    parsed?.pluginId === 'github' ? parsed.repoFullName : (suggestedRepos[0] ?? '')
  );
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

  const handleSave = async () => {
    const cleanRepo = repo.trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)) {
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
    const resolvedTitle =
      title.trim() || `${t('bot.triggers.plugins.github.title', 'GitHub')} · ${cleanRepo}`;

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
            repoFullName: cleanRepo,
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
          },
        },
      });
      if (reply) {
        toast.success(
          t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', { title: resolvedTitle })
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
              {t('bot.triggers.github.repoLabel', 'GitHub Repository')}
            </span>
            <Input
              value={repo}
              onChange={(event) => setRepo(event.target.value)}
              placeholder="owner/repo"
            />
            {suggestedRepos.length > 0 ? (
              <div {...stylex.props(styles.chipRow)}>
                {suggestedRepos.map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    onClick={() => setRepo(candidate)}
                    {...stylex.props(
                      styles.selectChip,
                      repo.trim() === candidate && styles.selectChipActive
                    )}
                  >
                    {candidate}
                  </button>
                ))}
              </div>
            ) : null}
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
              placeholder={repo.trim() ? `GitHub · ${repo.trim()}` : 'GitHub Issue Monitor'}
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
          },
        },
      });
      if (reply) {
        toast.success(
          t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', { title: resolvedTitle })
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
  machineTimeZone,
  saving,
  onSavingChange,
  onSaveSchedule,
  onSaved,
  onCancel,
  renderPermissionModeCards,
}: ConnectorPluginFormProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState('');
  const [recurrence, setRecurrence] = useState<ScheduleRecurrence>(() =>
    defaultScheduleRecurrence(machineTimeZone)
  );
  const [prompt, setPrompt] = useState(() =>
    t(
      'bot.triggers.schedule.defaultPrompt',
      'Review current project tasks and open pull requests, and send me a concise progress summary.'
    )
  );
  const [policyMode, setPolicyMode] = useState<BotTriggerPolicyMode>('summarize_and_notify');

  const handleSave = async () => {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      toast.error(t('bot.triggers.requireInstruction', 'Describe what the assistant should do.'));
      return;
    }
    onSavingChange(true);
    try {
      const ok = await onSaveSchedule({
        title: title.trim() || t('bot.triggers.schedule.defaultTitle', 'Scheduled Check-in'),
        recurrence,
        prompt: cleanPrompt,
        policyMode,
      });
      if (ok) onSaved();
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
              now={getServerNow()}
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
    supportsEdit: false,
    Form: ScheduleConnectorForm,
  },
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
}: {
  coordinatorSessionId: SessionId;
  botId?: BotId;
  machineId?: string;
  active?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const stableNow = useStableNow();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const currentUser = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const resolvedBot = useWorkspaceBotById(botId ?? coordinatorSessionId);
  const effectiveBotId = botId ?? resolvedBot?.id;
  const flockTriggers = useWorkspaceBotTriggers(effectiveBotId);
  const coordinatorSession = useAtomValue(
    sessionMetaAtomFamily(getSessionRoomId(coordinatorSessionId))
  ) as SessionMeta | undefined;
  const agents = useAtomValue(getAllAgentConfigAtom);
  const { roles } = useWorkspaceAgentRoles();
  const machines = useAtomValue(getMachineMetaMapAtom);
  const { doc: coordinatorDoc } = useSessionDoc(coordinatorSessionId, { syncEnabled: false });
  const schedules = useSchedules();

  const [view, setView] = useState<PanelView>({ kind: 'list' });
  const [connectorsStatus, setConnectorsStatus] = useState<BotConnectorStatusSummary | null>(null);
  const [lastCheckAtByTriggerId, setLastCheckAtByTriggerId] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const effectiveMachineId = (machineId ?? coordinatorSession?.machineId) as MachineId | undefined;
  const targetMachine = effectiveMachineId ? machines.get(effectiveMachineId) : undefined;
  const machineTimeZone = targetMachine?.timeZone ?? getDeviceTimeZone();

  useEffect(() => {
    setView({ kind: 'list' });
    setLastCheckAtByTriggerId({});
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
      if (doc.pluginId === 'schedule' || doc.id.startsWith('sched:')) continue;
      const liveCheckAt = Math.max(doc.lastCheckAt ?? 0, lastCheckAtByTriggerId[doc.id] ?? 0);
      items.push({
        kind: 'connector',
        id: doc.id,
        pluginId: doc.pluginId,
        title: doc.title,
        summary: doc.summary ?? doc.instruction,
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
      if (!res.ok) {
        toast.error(t('bot.triggers.saveError', 'Failed to save connector'), {
          description: res.error,
        });
        return null;
      }
      const reply = res.responses.find(
        (item): item is SessionBotTriggersResponse => item.type === 'session/bot-triggers_response'
      );
      if (!reply?.ok) {
        toast.error(t('bot.triggers.saveError', 'Failed to save connector'), {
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
      return reply;
    },
    [coordinatorSessionId, effectiveMachineId, t, workspaceId]
  );

  useEffect(() => {
    if (!active || !workspaceId || !effectiveMachineId) return;
    let cancelled = false;
    void sendLocalSessionControl({
      type: 'session/bot-triggers',
      machineId: effectiveMachineId,
      workspaceId: workspaceId as WorkspaceId,
      sessionId: coordinatorSessionId,
      action: { kind: 'status' },
    })
      .then((res) => {
        if (cancelled || !res.ok || !Array.isArray(res.responses)) return;
        const reply = res.responses.find(
          (item): item is SessionBotTriggersResponse =>
            item.type === 'session/bot-triggers_response'
        );
        if (reply?.connectors) setConnectorsStatus(reply.connectors);
        if (reply?.lastCheckAtByTriggerId) {
          setLastCheckAtByTriggerId(reply.lastCheckAtByTriggerId);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [active, coordinatorSessionId, effectiveMachineId, workspaceId]);

  const handleSelectPlugin = (plugin: ConnectorPluginManifest) => {
    if (plugin.status !== 'available') return;
    if (!CONNECTOR_PLUGIN_UI_REGISTRY[plugin.id]) return;
    setView({ kind: 'plugin', pluginId: plugin.id });
  };

  const handleSaveSchedule = useCallback(
    async (draft: ScheduleSaveDraft): Promise<boolean> => {
      if (!runtime || !currentUser || !coordinatorSession) {
        toast.error(t('bot.triggers.daemonUnavailable', 'Local daemon unavailable'));
        return false;
      }
      try {
        const history = await runtime.withSessionStore(coordinatorSessionId, (store) =>
          readSessionHistoryMetadata(store.sessionData.history)
        );
        const runConfig = resolveSessionConversationConfig(history);
        const scheduleId = uuid();
        const now = getServerNow();
        const trigger = applyScheduleRecurrence(
          withScheduleRecurrenceTimeZone(draft.recurrence, machineTimeZone),
          now
        );
        const resolved = resolveScheduleProposalTarget({
          meta: {
            proposalId: scheduleId,
            title: draft.title,
            prompt: draft.prompt,
            rule: { kind: 'daily', hour: 9, minute: 0 },
            destination: { kind: 'existing_session', sessionId: coordinatorSessionId },
          },
          conversation: {
            session: coordinatorSession,
            runConfig: {
              modeId: runConfig.modeId,
              modelId: runConfig.modelId,
              configOptionValues: runConfig.configOptionValues,
            },
          },
          agents,
          roles,
        });
        if (!resolved.ok) {
          toast.error(t('schedules.saveError', 'The schedule could not be saved.'));
          return false;
        }
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        await runtime.withScheduleStore(
          scheduleId,
          () =>
            new ScheduleRepository(runtime.repo, runtime.workspaceId, {
              protectedContent: runtime.contentMode === 'e2ee',
              signDeclaration: runtime.signScheduleDeclaration,
            }).save({
              scheduleId,
              activationId: uuid(),
              activityId: `bot-trigger-${scheduleId}`,
              actorId: currentUser.id,
              now,
              create: true,
              draft: {
                title: draft.title,
                prompt: draft.prompt,
                trigger,
                machineId: resolved.target.agentConfig.machineId,
                agent: resolved.target.agent,
                ...(resolved.target.project ? { project: resolved.target.project } : {}),
                destination: { kind: 'existing_session', sessionId: coordinatorSessionId },
                misfirePolicy: { kind: 'run_once' },
                overlapPolicy: 'queue_one',
                retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 },
              },
            }),
          { create: true }
        );
        await dispatchTriggerAction({
          kind: 'set_policy',
          triggerId: schedulePolicyTriggerId(scheduleId),
          scheduleId,
          title: draft.title,
          policy: { mode: draft.policyMode, maxChildrenPerRun: 2 },
        });
        toast.success(
          t('bot.triggers.enabledToast', 'Connector “{{title}}” enabled', {
            title: draft.title,
          })
        );
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    [
      agents,
      coordinatorSession,
      coordinatorSessionId,
      currentUser,
      dispatchTriggerAction,
      machineTimeZone,
      roles,
      runtime,
      t,
    ]
  );

  const handleToggleItem = async (item: UnifiedMountedItem) => {
    setBusyId(item.id);
    try {
      if (item.kind === 'connector') {
        await dispatchTriggerAction({
          kind: 'toggle',
          triggerId: item.id,
          enabled: !item.enabled,
        });
      } else if (runtime && currentUser) {
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        });
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.setEnabled({
            scheduleId: item.scheduleId,
            enabled: !item.enabled,
            actorId: currentUser.id,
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
            t('bot.triggers.checkedToast', 'Checked “{{title}}” for new events', {
              title: item.title,
            })
          );
        }
      } else if (runtime && currentUser) {
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        });
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.requestRun({
            scheduleId: item.scheduleId,
            actorId: currentUser.id,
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
      } else if (runtime && currentUser) {
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        const repo = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        });
        await runtime.withScheduleStore(item.scheduleId, () =>
          repo.delete(item.scheduleId, currentUser.id, getServerNow())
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

  const activePluginUi =
    view.kind === 'plugin' ? CONNECTOR_PLUGIN_UI_REGISTRY[view.pluginId] : undefined;

  const handleBack = () => {
    if (view.kind === 'plugin' && !view.editDoc) {
      setView({ kind: 'catalog' });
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
                view.kind === 'catalog' || (view.kind === 'plugin' && view.editDoc)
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
              {t('bot.triggers.mountedSection', 'Added Connectors')} ({mountedItems.length})
            </span>
          ) : (
            <div {...stylex.props(styles.titleStack)}>
              <span {...stylex.props(styles.titleMain)}>
                {view.kind === 'catalog'
                  ? t('bot.triggers.addConnector', 'Add Connector')
                  : activePluginUi
                    ? view.editDoc && activePluginUi.editTitleKey
                      ? t(activePluginUi.editTitleKey, activePluginUi.defaultEditTitle ?? '')
                      : t(activePluginUi.newTitleKey, activePluginUi.defaultNewTitle)
                    : t('bot.triggers.addConnector', 'Add Connector')}
              </span>
              <span {...stylex.props(styles.titleSub)}>
                {view.kind === 'catalog'
                  ? t(
                      'bot.triggers.hubSubtitle',
                      'Connect schedules and external event sources to wake your assistant.'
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

      {view.kind === 'plugin' && activePluginUi ? (
        <activePluginUi.Form
          key={`${view.pluginId}:${view.editDoc?.id ?? 'new'}`}
          editDoc={view.editDoc}
          pluginStatus={connectorsStatus?.plugins[view.pluginId]}
          roles={roles}
          machineTimeZone={machineTimeZone}
          saving={saving}
          onSavingChange={setSaving}
          onDispatchTriggerAction={dispatchTriggerAction}
          onSaveSchedule={handleSaveSchedule}
          onSaved={() => setView({ kind: 'list' })}
          onCancel={handleBack}
          renderPermissionModeCards={renderPermissionModeCards}
        />
      ) : (
        <div {...stylex.props(styles.bodyScroll)}>
          {view.kind === 'list' ? (
            mountedItems.length === 0 ? (
              <div {...stylex.props(styles.emptyBox)}>
                <span {...stylex.props(styles.emptyIconTile)}>
                  <Plug size={18} />
                </span>
                <p {...stylex.props(styles.emptyText)}>
                  {t(
                    'bot.triggers.emptyMounted',
                    'No connectors added yet. Click "Add Connector" to connect schedules, GitHub, or other sources.'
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
                    if (item.lastCheckAt) {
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
                                item.kind === 'connector'
                                  ? t('bot.triggers.checkNow', 'Check now')
                                  : t('bot.triggers.runNow', 'Run now')
                              }
                              {...stylex.props(styles.iconActionBtn)}
                            >
                              {item.kind === 'connector' ? (
                                <RefreshCw size={13} />
                              ) : (
                                <Play size={13} />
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
                  plugin.status === 'available' && Boolean(CONNECTOR_PLUGIN_UI_REGISTRY[plugin.id]);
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

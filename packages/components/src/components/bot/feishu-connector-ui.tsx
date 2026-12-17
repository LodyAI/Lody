import * as stylex from '@stylexjs/stylex';
import {
  maskExternalId,
  type BotChannelContextSummary,
  type BotChannelSettings,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotTriggerAction,
  type SessionBotTriggersResponse,
  type SessionId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  AlertCircle,
  Check,
  KeyRound,
  MessageSquare,
  Pencil,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserMinus,
  Users,
} from 'lucide-react';
import { useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { toast } from '@/lib/toast';

export interface ConnectionConnectFormProps {
  readonly botName: string;
  readonly existingConnection?: BotConnectionDoc;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onDispatchAction: (
    action: BotTriggerAction
  ) => Promise<SessionBotTriggersResponse | null>;
  readonly onConnected: (connectionId: string) => void;
  readonly onCancel: () => void;
}

export interface ConnectionDetailViewProps {
  readonly connection: BotConnectionDoc;
  readonly providerLabel: string;
  readonly runtimeStatus?: BotConnectionRuntimeStatus;
  readonly machineName: string;
  readonly pendingPairings: readonly BotConnectionPendingPairing[];
  readonly channelContexts: readonly BotChannelContextSummary[];
  readonly knownGroups: readonly BotConnectionGroupSummary[];
  readonly stableNow: Date;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onDispatchAction: (
    action: BotTriggerAction
  ) => Promise<SessionBotTriggersResponse | null>;
  readonly onRefreshStatus: () => Promise<void>;
  readonly onEditCredentials: () => void;
  readonly onOpenSession?: (sessionId: SessionId) => void;
  readonly onDeleted: () => void;
}

export interface ConnectionPluginUiDefinition {
  readonly connectTitleKey: string;
  readonly defaultConnectTitle: string;
  readonly editTitleKey: string;
  readonly defaultEditTitle: string;
  readonly connectSubtitleKey: string;
  readonly defaultConnectSubtitle: string;
  readonly detailSubtitleKey: string;
  readonly defaultDetailSubtitle: string;
  readonly ConnectForm: ComponentType<ConnectionConnectFormProps>;
  readonly DetailView: ComponentType<ConnectionDetailViewProps>;
}

const ACCENT_SOFT = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 40%)`;
const SUCCESS_SOFT = `color-mix(in oklab, transparent, ${colors.success} 14%)`;
const WARNING_SOFT = `color-mix(in oklab, transparent, ${colors.warning} 15%)`;
const DANGER_SOFT = `color-mix(in oklab, transparent, ${colors.destructive} 14%)`;
const SUBTLE_FILL = `color-mix(in oklab, transparent, ${colors.label} 4.5%)`;
const SUBTLE_HOVER = `color-mix(in oklab, transparent, ${colors.label} 8%)`;

const styles = stylex.create({
  bodyScroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[3],
    overflowY: 'auto',
    flex: 1,
    minHeight: 0,
  },
  formStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  fieldBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: 5,
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
  },
  fieldHint: {
    fontSize: 11,
    lineHeight: '1.45',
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
    paddingBlock: 5,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: { default: colors.elevatedBackground, ':hover': SUBTLE_HOVER },
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
  },
  selectChipActive: {
    borderColor: ACCENT_BORDER,
    backgroundColor: ACCENT_SOFT,
    color: colors.accent,
  },
  guideBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: 11,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: SUBTLE_FILL,
    fontSize: 11.5,
    lineHeight: '1.5',
    color: colors.secondaryLabel,
  },
  guideTitle: {
    fontWeight: 600,
    color: colors.label,
    fontSize: text.footnoteSize,
  },
  guideCode: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: 11,
    paddingInline: 4,
    paddingBlock: 1,
    borderRadius: 4,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
  },
  sectionCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: 12,
    borderRadius: radius.large,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  sectionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
  },
  metaGrid: {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    columnGap: 12,
    rowGap: 6,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  metaKey: {
    color: colors.secondaryLabel,
  },
  metaVal: {
    color: colors.label,
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  switchRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  switchText: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
  },
  statusPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    paddingBlock: 2,
    paddingInline: 8,
    borderRadius: 999,
    fontSize: 11,
    lineHeight: '1.35',
    fontWeight: 600,
    backgroundColor: SUBTLE_FILL,
    color: colors.secondaryLabel,
  },
  statusSuccess: {
    backgroundColor: SUCCESS_SOFT,
    color: colors.success,
  },
  statusWarn: {
    backgroundColor: WARNING_SOFT,
    color: colors.warning,
  },
  statusDanger: {
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    backgroundColor: 'currentColor',
  },
  errorBanner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 6,
    padding: 8,
    borderRadius: radius.medium,
    backgroundColor: DANGER_SOFT,
    color: colors.destructive,
    fontSize: 11.5,
    lineHeight: '1.45',
  },
  pendingNotice: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingBlock: 7,
    paddingInline: 10,
    borderRadius: radius.medium,
    backgroundColor: WARNING_SOFT,
    color: colors.warning,
    fontSize: 11.5,
    fontWeight: 500,
  },
  pairRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  pairInput: {
    flex: 1,
    minWidth: 0,
  },
  identityList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  identityRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingBlock: 7,
    paddingInline: 9,
    borderRadius: radius.medium,
    backgroundColor: SUBTLE_FILL,
  },
  identityInfo: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
  },
  identityPrimary: {
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  identitySub: {
    fontSize: 11,
    color: colors.secondaryLabel,
  },
  contextRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingBlock: 7,
    paddingInline: 9,
    borderRadius: radius.medium,
    backgroundColor: { default: SUBTLE_FILL, ':hover': SUBTLE_HOVER },
  },
  contextBtn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 2,
    borderWidth: 0,
    backgroundColor: 'transparent',
    padding: 0,
    cursor: 'pointer',
    minWidth: 0,
    flex: 1,
    textAlign: 'left',
  },
  iconBtn: {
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
    color: colors.secondaryLabel,
    cursor: 'pointer',
    flexShrink: 0,
  },
  iconBtnDanger: {
    color: { default: colors.secondaryLabel, ':hover': colors.destructive },
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingBlock: 10,
    paddingInline: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    flexShrink: 0,
  },
  footerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    marginLeft: 'auto',
  },
});

/**
 * Reusable connection detail view shared across all bidirectional IM Channel
 * connector plugins (Feishu, Slack, Telegram, Discord, etc.).
 */
export function ChannelConnectionDetailView({
  connection,
  providerLabel,
  runtimeStatus,
  machineName,
  pendingPairings,
  channelContexts,
  knownGroups,
  stableNow,
  saving,
  onSavingChange,
  onDispatchAction,
  onRefreshStatus,
  onEditCredentials,
  onOpenSession,
  onDeleted,
}: ConnectionDetailViewProps) {
  const { t } = useTranslation();
  const [pairingCode, setPairingCode] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const effectiveState = !connection.enabled
    ? 'paused'
    : (runtimeStatus?.state ?? (connection.lastError ? 'error' : 'disconnected'));
  const effectiveError = runtimeStatus?.lastError ?? connection.lastError;

  const statusTone =
    effectiveState === 'connected'
      ? styles.statusSuccess
      : effectiveState === 'connecting' || effectiveState === 'reconnecting'
        ? styles.statusWarn
        : effectiveState === 'error'
          ? styles.statusDanger
          : undefined;
  const statusLabel =
    effectiveState === 'connected'
      ? t('bot.triggers.status.connected', 'Connected')
      : effectiveState === 'connecting'
        ? t('bot.triggers.feishu.stateConnecting', 'Connecting…')
        : effectiveState === 'reconnecting'
          ? t('bot.triggers.feishu.stateReconnecting', 'Reconnecting…')
          : effectiveState === 'error'
            ? t('bot.triggers.status.error', 'Error')
            : effectiveState === 'paused'
              ? t('bot.triggers.status.paused', 'Paused')
              : t('bot.triggers.feishu.stateDisconnected', 'Disconnected');

  const handleToggleEnabled = async (enabled: boolean) => {
    onSavingChange(true);
    try {
      await onDispatchAction({
        kind: 'connection_toggle',
        connectionId: connection.id,
        enabled,
      });
    } finally {
      onSavingChange(false);
    }
  };

  const handleUpdateChannelSetting = async (patch: Partial<BotChannelSettings>) => {
    onSavingChange(true);
    try {
      await onDispatchAction({
        kind: 'connection_upsert',
        payload: {
          connectionId: connection.id,
          title: connection.title,
          enabled: connection.enabled,
          config: {
            ...connection.config,
            channel: { ...connection.config.channel, ...patch },
          },
        },
      });
    } finally {
      onSavingChange(false);
    }
  };

  const allowedGroupIds = connection.config.channel.allowedGroupIds ?? [];

  const handleToggleGroupAuthorized = async (chatId: string, allowed: boolean) => {
    const next = allowed
      ? [...new Set([...allowedGroupIds, chatId])]
      : allowedGroupIds.filter((id) => id !== chatId);
    await handleUpdateChannelSetting({ allowedGroupIds: next });
  };

  const handleConfirmPairing = async () => {
    const cleaned = pairingCode.replace(/\s+/g, '').trim();
    if (!/^\d{6}$/.test(cleaned)) {
      toast.error(
        t('bot.triggers.feishu.invalidCode', 'Enter the 6-digit pairing code shown in Feishu.')
      );
      return;
    }
    onSavingChange(true);
    try {
      const reply = await onDispatchAction({
        kind: 'connection_pair_confirm',
        connectionId: connection.id,
        code: cleaned,
      });
      if (reply) {
        setPairingCode('');
        toast.success(
          t(
            'bot.triggers.feishu.pairedToast',
            'Owner identity paired — you can now chat with this Bot in Feishu.'
          )
        );
      } else {
        void onRefreshStatus();
      }
    } finally {
      onSavingChange(false);
    }
  };

  const handleUnbind = async (externalUserId: string) => {
    onSavingChange(true);
    try {
      const reply = await onDispatchAction({
        kind: 'connection_unbind_identity',
        connectionId: connection.id,
        externalUserId,
      });
      if (reply) {
        toast.success(t('bot.triggers.feishu.unboundToast', 'Feishu identity unbound'));
      }
    } finally {
      onSavingChange(false);
    }
  };

  const handleDisconnect = async () => {
    onSavingChange(true);
    try {
      const reply = await onDispatchAction({
        kind: 'connection_delete',
        connectionId: connection.id,
      });
      if (reply) {
        toast.success(t('bot.triggers.feishu.disconnectedToast', 'Feishu disconnected'));
        onDeleted();
      }
    } finally {
      onSavingChange(false);
    }
  };

  const handleResetContext = async (conversationKey: string) => {
    if (saving) return;
    onSavingChange(true);
    try {
      await onDispatchAction({
        kind: 'connection_reset_context',
        connectionId: connection.id,
        conversationKey,
      });
    } finally {
      onSavingChange(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshStatus();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <>
      <div {...stylex.props(styles.bodyScroll)} data-testid="channel-connection-detail">
        <div {...stylex.props(styles.sectionCard)}>
          <div {...stylex.props(styles.sectionHeader)}>
            <span {...stylex.props(styles.statusPill, statusTone)}>
              <span {...stylex.props(styles.statusDot)} aria-hidden="true" />
              {statusLabel}
            </span>
            <div {...stylex.props(styles.chipRow)}>
              <button
                type="button"
                disabled={refreshing || saving}
                onClick={() => void handleRefresh()}
                title={t('common.refresh', 'Refresh')}
                {...stylex.props(styles.iconBtn)}
              >
                <RefreshCw size={13} />
              </button>
              <Switch
                checked={connection.enabled}
                disabled={saving}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
                aria-label={connection.title}
              />
            </div>
          </div>

          <div {...stylex.props(styles.metaGrid)}>
            <span {...stylex.props(styles.metaKey)}>{providerLabel}</span>
            <span {...stylex.props(styles.metaVal)}>
              {connection.remoteBotName || connection.title}
            </span>
            <span {...stylex.props(styles.metaKey)}>
              {t('bot.triggers.feishu.machineLabel', 'Host Machine')}
            </span>
            <span {...stylex.props(styles.metaVal)}>{machineName}</span>
            {connection.accountLabel ? (
              <>
                <span {...stylex.props(styles.metaKey)}>App ID</span>
                <span {...stylex.props(styles.metaVal)}>{connection.accountLabel}</span>
              </>
            ) : null}
            <span {...stylex.props(styles.metaKey)}>
              {t('bot.triggers.feishu.accessScopeLabel', 'Access Scope')}
            </span>
            <span {...stylex.props(styles.metaVal)}>
              {allowedGroupIds.length > 0
                ? t(
                    'bot.triggers.feishu.accessOwnerAndGroups',
                    'Owner + {{count}} authorized group(s)',
                    { count: allowedGroupIds.length }
                  )
                : t('bot.triggers.feishu.accessOwnerOnly', 'Owner only (paired identity)')}
            </span>
          </div>

          {effectiveError ? (
            <div {...stylex.props(styles.errorBanner)}>
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{effectiveError}</span>
            </div>
          ) : null}
        </div>

        <div {...stylex.props(styles.sectionCard)}>
          <div {...stylex.props(styles.sectionHeader)}>
            <span {...stylex.props(styles.sectionTitle)}>
              <KeyRound size={13} />
              {t('bot.triggers.feishu.pairingTitle', 'Owner Identity Binding')}
            </span>
            {connection.boundIdentities.length > 0 ? (
              <span {...stylex.props(styles.statusPill, styles.statusSuccess)}>
                <UserCheck size={11} />
                {t('bot.triggers.feishu.pairedCount', '{{count}} bound', {
                  count: connection.boundIdentities.length,
                })}
              </span>
            ) : null}
          </div>

          {pendingPairings.map((pending) => (
            <div key={pending.pairingId} {...stylex.props(styles.pendingNotice)}>
              <span>
                {t(
                  'bot.triggers.feishu.pendingPairingNotice',
                  'Pending pairing from {{user}} · enter the 6-digit code sent in Feishu',
                  { user: pending.externalUserIdMasked }
                )}
              </span>
            </div>
          ))}

          {connection.boundIdentities.length === 0 ? (
            <span {...stylex.props(styles.fieldHint)}>
              {t(
                'bot.triggers.feishu.pairingHint',
                'Send any message to your bot in Feishu to receive a 6-digit pairing code, then enter it here to bind your owner account.'
              )}
            </span>
          ) : null}

          <div {...stylex.props(styles.pairRow)}>
            <div {...stylex.props(styles.pairInput)}>
              <Input
                value={pairingCode}
                onChange={(event) => setPairingCode(event.target.value)}
                placeholder={t('bot.triggers.feishu.pairingPlaceholder', '6-digit pairing code')}
                maxLength={6}
                inputMode="numeric"
                data-testid="channel-pairing-code-input"
              />
            </div>
            <Button
              variant="primary"
              disabled={saving || pairingCode.trim().length < 6}
              onClick={() => void handleConfirmPairing()}
              data-testid="channel-pairing-confirm-btn"
            >
              {t('bot.triggers.feishu.confirmPairing', 'Pair')}
            </Button>
          </div>

          {connection.boundIdentities.length > 0 ? (
            <div {...stylex.props(styles.identityList)}>
              {connection.boundIdentities.map((binding) => (
                <div key={binding.externalUserId} {...stylex.props(styles.identityRow)}>
                  <div {...stylex.props(styles.identityInfo)}>
                    <span {...stylex.props(styles.identityPrimary)}>
                      {binding.displayName || maskExternalId(binding.externalUserId)}
                    </span>
                    <span {...stylex.props(styles.identitySub)}>
                      {t('bot.triggers.feishu.boundAt', 'Bound {{time}}', {
                        time: formatLocalizedRelativeTime(binding.boundAt, t, stableNow),
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleUnbind(binding.externalUserId)}
                    title={t('bot.triggers.feishu.unbind', 'Unbind')}
                    {...stylex.props(styles.iconBtn, styles.iconBtnDanger)}
                  >
                    <UserMinus size={13} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <div {...stylex.props(styles.sectionCard)}>
          <span {...stylex.props(styles.sectionTitle)}>
            <ShieldCheck size={13} />
            {t('bot.triggers.feishu.channelSettingsTitle', 'Channel Settings')}
          </span>

          <div {...stylex.props(styles.switchRow)}>
            <div {...stylex.props(styles.switchText)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.triggers.feishu.enableDm', 'Receive Direct Messages')}
              </span>
              <span {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.triggers.feishu.enableDmHint',
                  'Chat continuously with this Bot via Feishu 1:1 DM.'
                )}
              </span>
            </div>
            <Switch
              checked={connection.config.channel.enableDm}
              disabled={saving}
              onCheckedChange={(checked) => void handleUpdateChannelSetting({ enableDm: checked })}
            />
          </div>

          <div {...stylex.props(styles.switchRow)}>
            <div {...stylex.props(styles.switchText)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.triggers.feishu.enableGroupAt', 'Receive Group @Mentions')}
              </span>
              <span {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.triggers.feishu.enableGroupAtHint',
                  'Respond when the DM-paired owner @mentions this Bot in group chats, keeping one continuous conversation per group.'
                )}
              </span>
            </div>
            <Switch
              checked={connection.config.channel.enableGroupAt}
              disabled={saving}
              onCheckedChange={(checked) =>
                void handleUpdateChannelSetting({ enableGroupAt: checked })
              }
            />
          </div>

          <div {...stylex.props(styles.switchRow)}>
            <div {...stylex.props(styles.switchText)}>
              <span {...stylex.props(styles.fieldLabel)}>
                {t('bot.triggers.feishu.replyInOriginal', 'Reply to Original Message')}
              </span>
              <span {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.triggers.feishu.replyInOriginalHint',
                  'Quote-reply to your latest Feishu message when answering directly.'
                )}
              </span>
            </div>
            <Switch
              checked={connection.config.channel.replyToMessage}
              disabled={saving}
              onCheckedChange={(checked) =>
                void handleUpdateChannelSetting({ replyToMessage: checked })
              }
            />
          </div>
        </div>

        {connection.config.channel.enableGroupAt ? (
          <div {...stylex.props(styles.sectionCard)}>
            <div {...stylex.props(styles.sectionHeader)}>
              <span {...stylex.props(styles.sectionTitle)}>
                <Users size={13} />
                {t('bot.triggers.feishu.groupAuthTitle', 'Group Member Access')}
              </span>
              <div {...stylex.props(styles.chipRow)}>
                {allowedGroupIds.length > 0 ? (
                  <span {...stylex.props(styles.statusPill, styles.statusSuccess)}>
                    {t('bot.triggers.feishu.groupAuthCount', '{{count}} allowed', {
                      count: allowedGroupIds.length,
                    })}
                  </span>
                ) : null}
                <button
                  type="button"
                  disabled={refreshing || saving}
                  onClick={() => void handleRefresh()}
                  title={t('common.refresh', 'Refresh')}
                  {...stylex.props(styles.iconBtn)}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </div>

            <span {...stylex.props(styles.fieldHint)}>
              {t(
                'bot.triggers.feishu.groupAuthHint',
                'You can always @mention this Bot in any group. Turn on a group below to let all members of that group @mention it too. Groups appear here automatically once @mentioned.'
              )}
            </span>

            {knownGroups.length === 0 ? (
              <span {...stylex.props(styles.fieldHint)}>
                {t(
                  'bot.triggers.feishu.groupAuthEmpty',
                  'No groups detected yet — add this bot to a Feishu group, @mention it once, then click Refresh.'
                )}
              </span>
            ) : (
              <div {...stylex.props(styles.identityList)}>
                {knownGroups.map((group) => {
                  const isAllowed = allowedGroupIds.includes(group.chatId);
                  return (
                    <div key={group.chatId} {...stylex.props(styles.identityRow)}>
                      <div {...stylex.props(styles.identityInfo)}>
                        <span {...stylex.props(styles.identityPrimary)}>
                          {group.title || maskExternalId(group.chatId)}
                        </span>
                        <span {...stylex.props(styles.identitySub)}>
                          {isAllowed
                            ? t('bot.triggers.feishu.groupAuthStatusAllowed', 'All group members')
                            : t('bot.triggers.feishu.groupAuthStatusOwnerOnly', 'Owner only')}
                          {' · '}
                          {formatLocalizedRelativeTime(group.lastSeenAt, t, stableNow)}
                        </span>
                      </div>
                      <Switch
                        checked={isAllowed}
                        disabled={saving || connection.boundIdentities.length === 0}
                        onCheckedChange={(checked) =>
                          void handleToggleGroupAuthorized(group.chatId, checked)
                        }
                        aria-label={group.title || group.chatId}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}

        {channelContexts.length > 0 ? (
          <div {...stylex.props(styles.sectionCard)}>
            <span {...stylex.props(styles.sectionTitle)}>
              <MessageSquare size={13} />
              {t('bot.triggers.feishu.activeConversations', 'Feishu Conversations')}
            </span>
            <div {...stylex.props(styles.identityList)}>
              {channelContexts.map((ctx) => (
                <div key={ctx.contextSessionId} {...stylex.props(styles.contextRow)}>
                  <button
                    type="button"
                    onClick={() => onOpenSession?.(ctx.contextSessionId)}
                    {...stylex.props(styles.contextBtn)}
                  >
                    <span {...stylex.props(styles.identityPrimary)}>{ctx.title}</span>
                    <span {...stylex.props(styles.identitySub)}>
                      {t('bot.triggers.feishu.contextMeta', '{{turns}} turns · {{time}}', {
                        turns: ctx.turnCount,
                        time: formatLocalizedRelativeTime(ctx.lastUsedAt, t, stableNow),
                      })}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleResetContext(ctx.conversationKey)}
                    title={t('bot.triggers.feishu.resetContext', 'Start fresh conversation')}
                    {...stylex.props(styles.iconBtn)}
                  >
                    <RotateCcw size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div {...stylex.props(styles.footerBar)}>
        <Button
          variant="ghost"
          disabled={saving}
          onClick={() => void handleDisconnect()}
          data-testid="channel-disconnect-btn"
        >
          <Trash2 size={13} />
          {t('bot.triggers.feishu.disconnect', 'Disconnect')}
        </Button>
        <Button variant="ghost" disabled={saving} onClick={onEditCredentials}>
          <Pencil size={13} />
          {t('bot.triggers.feishu.editCredentials', 'Edit Credentials')}
        </Button>
      </div>
    </>
  );
}

/** Feishu-specific credential form plugged into `CONNECTION_PLUGIN_UI_REGISTRY`. */
export function FeishuConnectForm({
  botName,
  existingConnection,
  saving,
  onSavingChange,
  onDispatchAction,
  onConnected,
  onCancel,
}: ConnectionConnectFormProps) {
  const { t } = useTranslation();
  const initialDomain =
    existingConnection?.config.settings.domain === 'lark' ? 'lark' : ('feishu' as const);
  const initialAppId =
    typeof existingConnection?.config.settings.appId === 'string'
      ? existingConnection.config.settings.appId
      : '';

  const [domain, setDomain] = useState<'feishu' | 'lark'>(initialDomain);
  const [appId, setAppId] = useState(initialAppId);
  const [appSecret, setAppSecret] = useState('');

  const handleConnect = async () => {
    const cleanAppId = appId.trim();
    const cleanSecret = appSecret.trim();
    if (!cleanAppId) {
      toast.error(t('bot.triggers.feishu.requireAppId', 'Enter your Feishu App ID.'));
      return;
    }
    if (!existingConnection && !cleanSecret) {
      toast.error(t('bot.triggers.feishu.requireAppSecret', 'Enter your Feishu App Secret.'));
      return;
    }

    onSavingChange(true);
    try {
      const reply = await onDispatchAction({
        kind: 'connection_upsert',
        payload: {
          ...(existingConnection ? { connectionId: existingConnection.id } : {}),
          title: existingConnection?.title,
          enabled: true,
          config: {
            pluginId: 'feishu',
            settings: {
              domain,
              appId: cleanAppId,
            },
            channel: existingConnection?.config.channel ?? {
              enableDm: true,
              enableGroupAt: true,
              replyToMessage: true,
              accessPolicy: 'owner_only',
              allowedGroupIds: [],
            },
          },
          ...(cleanSecret ? { secrets: { appSecret: cleanSecret } } : {}),
        },
      });
      if (reply?.connectionId) {
        toast.success(
          t('bot.triggers.feishu.connectedToast', 'Feishu bot “{{name}}” connected', {
            name: reply.remoteBotName || botName,
          })
        );
        onConnected(reply.connectionId);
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
              {t('bot.triggers.feishu.regionLabel', 'Platform Region')}
            </span>
            <div {...stylex.props(styles.chipRow)}>
              <button
                type="button"
                onClick={() => setDomain('feishu')}
                {...stylex.props(styles.selectChip, domain === 'feishu' && styles.selectChipActive)}
              >
                {domain === 'feishu' ? <Check size={12} /> : null}
                {t('bot.triggers.feishu.regionFeishu', 'Feishu (open.feishu.cn)')}
              </button>
              <button
                type="button"
                onClick={() => setDomain('lark')}
                {...stylex.props(styles.selectChip, domain === 'lark' && styles.selectChipActive)}
              >
                {domain === 'lark' ? <Check size={12} /> : null}
                {t('bot.triggers.feishu.regionLark', 'Lark (open.larksuite.com)')}
              </button>
            </div>
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>App ID</span>
            <Input
              value={appId}
              onChange={(event) => setAppId(event.target.value)}
              placeholder="cli_xxxxxxxxxxxxx"
              autoComplete="off"
              data-testid="feishu-app-id-input"
            />
          </div>

          <div {...stylex.props(styles.fieldBlock)}>
            <span {...stylex.props(styles.fieldLabel)}>App Secret</span>
            <Input
              type="password"
              value={appSecret}
              onChange={(event) => setAppSecret(event.target.value)}
              placeholder={
                existingConnection
                  ? t(
                      'bot.triggers.feishu.secretKeepPlaceholder',
                      'Leave blank to keep stored App Secret'
                    )
                  : '••••••••••••••••'
              }
              autoComplete="new-password"
              data-testid="feishu-app-secret-input"
            />
            <span {...stylex.props(styles.fieldHint)}>
              {t(
                'bot.triggers.feishu.secretLocalHint',
                'Stored only in this machine’s local credential vault; never synced to workspace storage.'
              )}
            </span>
          </div>

          <div {...stylex.props(styles.guideBox)}>
            <span {...stylex.props(styles.guideTitle)}>
              {t('bot.triggers.feishu.setupTitle', 'Feishu Open Platform Checklist')}
            </span>
            <span>
              1.{' '}
              {t(
                'bot.triggers.feishu.setupStep1',
                'Create a self-built app, enable Bot capability, and grant permissions:'
              )}{' '}
              <code {...stylex.props(styles.guideCode)}>im:message.p2p_msg:readonly</code>,{' '}
              <code {...stylex.props(styles.guideCode)}>im:message.group_at_msg:readonly</code>,{' '}
              <code {...stylex.props(styles.guideCode)}>im:message:readonly</code>,{' '}
              <code {...stylex.props(styles.guideCode)}>im:message:send_as_bot</code>,{' '}
              <code {...stylex.props(styles.guideCode)}>im:message.reactions:write_only</code>.
            </span>
            <span>
              2.{' '}
              {t(
                'bot.triggers.feishu.setupStep2',
                'Under Events & Callbacks, choose WebSocket long-connection (no public IP needed) and subscribe to'
              )}{' '}
              <code {...stylex.props(styles.guideCode)}>im.message.receive_v1</code>,{' '}
              <code {...stylex.props(styles.guideCode)}>card.action.trigger</code>.
            </span>
            <span>
              3.{' '}
              {t(
                'bot.triggers.feishu.setupStep3',
                'Publish an app version, then click Test & Connect below.'
              )}
            </span>
          </div>
        </div>
      </div>

      <div {...stylex.props(styles.footerBar)}>
        <div {...stylex.props(styles.footerRight)}>
          <Button variant="ghost" onClick={onCancel} disabled={saving}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={saving}
            onClick={() => void handleConnect()}
            data-testid="feishu-connect-submit"
          >
            {saving
              ? t('bot.triggers.feishu.connecting', 'Connecting…')
              : t('bot.triggers.feishu.testAndConnect', 'Test & Connect')}
          </Button>
        </div>
      </div>
    </>
  );
}

export const feishuConnectionUiPlugin: ConnectionPluginUiDefinition = {
  connectTitleKey: 'bot.triggers.feishu.connectTitle',
  defaultConnectTitle: 'Connect Feishu',
  editTitleKey: 'bot.triggers.feishu.editTitle',
  defaultEditTitle: 'Edit Feishu Connection',
  connectSubtitleKey: 'bot.triggers.feishu.connectSubtitle',
  defaultConnectSubtitle: 'Connect this Bot to Feishu via a local WebSocket long-connection.',
  detailSubtitleKey: 'bot.triggers.feishu.detailSubtitle',
  defaultDetailSubtitle: 'Manage live connection status, owner DM pairing, and DM / group replies.',
  ConnectForm: FeishuConnectForm,
  DetailView: ChannelConnectionDetailView,
};

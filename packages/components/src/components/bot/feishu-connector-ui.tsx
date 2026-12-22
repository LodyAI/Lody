import * as stylex from '@stylexjs/stylex';
import {
  getBotConnectionBoundIdentityCount,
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
import {
  connectorStyles,
  getStatusPillToneStyle,
  resolveConnectionStatus,
  runWithSaving,
} from './bot-connector-shared';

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

const styles = stylex.create({
  formStackCompact: {
    gap: space[3],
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
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: 11,
    paddingInline: space[1],
    paddingBlock: 1,
    borderRadius: 4,
    backgroundColor: colors.elevatedBackground,
    color: colors.label,
  },
  sectionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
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
    columnGap: space[3],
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
  errorBanner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 6,
    padding: space[2],
    borderRadius: radius.medium,
    fontSize: 11.5,
    lineHeight: '1.45',
  },
  pendingNotice: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: 7,
    paddingInline: 10,
    borderRadius: radius.medium,
    fontSize: 11.5,
    fontWeight: 500,
  },
  pairRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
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
    gap: space[2],
    paddingBlock: 7,
    paddingInline: 9,
    borderRadius: radius.medium,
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

  const status = resolveConnectionStatus(connection, runtimeStatus, t);
  const statusTone = getStatusPillToneStyle(status.tone);
  const effectiveError = status.detail ?? runtimeStatus?.lastError ?? connection.lastError;
  const boundIdentityCount = getBotConnectionBoundIdentityCount(connection);

  const handleToggleEnabled = (enabled: boolean) =>
    runWithSaving(onSavingChange, () =>
      onDispatchAction({
        kind: 'connection_toggle',
        connectionId: connection.id,
        enabled,
      })
    );

  const handleUpdateChannelSetting = (patch: Partial<BotChannelSettings>) =>
    runWithSaving(onSavingChange, () =>
      onDispatchAction({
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
      })
    );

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
    await runWithSaving(onSavingChange, async () => {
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
    });
  };

  const handleUnbind = (externalUserId: string) =>
    runWithSaving(onSavingChange, async () => {
      const reply = await onDispatchAction({
        kind: 'connection_unbind_identity',
        connectionId: connection.id,
        externalUserId,
      });
      if (reply) {
        toast.success(t('bot.triggers.feishu.unboundToast', 'Feishu identity unbound'));
      }
    });

  const handleDisconnect = () =>
    runWithSaving(onSavingChange, async () => {
      const reply = await onDispatchAction({
        kind: 'connection_delete',
        connectionId: connection.id,
      });
      if (reply) {
        toast.success(t('bot.triggers.feishu.disconnectedToast', 'Feishu disconnected'));
        onDeleted();
      }
    });

  const handleResetContext = async (conversationKey: string) => {
    if (saving) return;
    await runWithSaving(onSavingChange, () =>
      onDispatchAction({
        kind: 'connection_reset_context',
        connectionId: connection.id,
        conversationKey,
      })
    );
  };

  const handleRefresh = () => runWithSaving(setRefreshing, onRefreshStatus);

  return (
    <>
      <div {...stylex.props(connectorStyles.bodyScroll)} data-testid="channel-connection-detail">
        <div {...stylex.props(connectorStyles.sectionCard)}>
          <div {...stylex.props(styles.sectionHeader)}>
            <span {...stylex.props(connectorStyles.statusPill, statusTone)}>
              <span {...stylex.props(connectorStyles.statusDot)} aria-hidden="true" />
              {status.label}
            </span>
            <div {...stylex.props(connectorStyles.chipRow)}>
              <button
                type="button"
                disabled={refreshing || saving}
                onClick={() => void handleRefresh()}
                title={t('common.refresh', 'Refresh')}
                {...stylex.props(connectorStyles.iconActionBtn, connectorStyles.iconActionBordered)}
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
            <div {...stylex.props(styles.errorBanner, connectorStyles.dangerSurface)}>
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{effectiveError}</span>
            </div>
          ) : boundIdentityCount > 0 ? (
            <span {...stylex.props(connectorStyles.fieldHint)}>
              {t(
                'bot.triggers.feishu.identityDetailsHostOnly',
                'Bound identity details stay on the host machine and load when it is online.'
              )}
            </span>
          ) : null}
        </div>

        <div {...stylex.props(connectorStyles.sectionCard)}>
          <div {...stylex.props(styles.sectionHeader)}>
            <span {...stylex.props(styles.sectionTitle)}>
              <KeyRound size={13} />
              {t('bot.triggers.feishu.pairingTitle', 'Owner Identity Binding')}
            </span>
            {boundIdentityCount > 0 ? (
              <span
                {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillSuccess)}
              >
                <UserCheck size={11} />
                {t('bot.triggers.feishu.pairedCount', '{{count}} bound', {
                  count: boundIdentityCount,
                })}
              </span>
            ) : null}
          </div>

          {pendingPairings.map((pending) => (
            <div
              key={pending.pairingId}
              {...stylex.props(styles.pendingNotice, connectorStyles.warningSurface)}
            >
              <span>
                {t(
                  'bot.triggers.feishu.pendingPairingNotice',
                  'Pending pairing from {{user}} · enter the 6-digit code sent in Feishu',
                  { user: pending.externalUserIdMasked }
                )}
              </span>
            </div>
          ))}

          {boundIdentityCount === 0 ? (
            <span {...stylex.props(connectorStyles.fieldHint)}>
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
                <div
                  key={binding.externalUserId}
                  {...stylex.props(styles.identityRow, connectorStyles.subtleFill)}
                >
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
                    {...stylex.props(
                      connectorStyles.iconActionBtn,
                      connectorStyles.iconActionBordered,
                      connectorStyles.iconActionDanger
                    )}
                  >
                    <UserMinus size={13} />
                  </button>
                </div>
              ))}
            </div>
          ) : boundIdentityCount > 0 ? (
            <span {...stylex.props(connectorStyles.fieldHint)}>
              {t(
                'bot.triggers.feishu.identityDetailsHostOnly',
                'Bound identity details stay on the host machine and load when it is online.'
              )}
            </span>
          ) : null}
        </div>

        <div {...stylex.props(connectorStyles.sectionCard)}>
          <span {...stylex.props(styles.sectionTitle)}>
            <ShieldCheck size={13} />
            {t('bot.triggers.feishu.channelSettingsTitle', 'Channel Settings')}
          </span>

          <div {...stylex.props(styles.switchRow)}>
            <div {...stylex.props(styles.switchText)}>
              <span {...stylex.props(connectorStyles.fieldLabel)}>
                {t('bot.triggers.feishu.enableDm', 'Receive Direct Messages')}
              </span>
              <span {...stylex.props(connectorStyles.fieldHint)}>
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
              <span {...stylex.props(connectorStyles.fieldLabel)}>
                {t('bot.triggers.feishu.enableGroupAt', 'Receive Group @Mentions')}
              </span>
              <span {...stylex.props(connectorStyles.fieldHint)}>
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
              <span {...stylex.props(connectorStyles.fieldLabel)}>
                {t('bot.triggers.feishu.replyInOriginal', 'Reply to Original Message')}
              </span>
              <span {...stylex.props(connectorStyles.fieldHint)}>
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
          <div {...stylex.props(connectorStyles.sectionCard)}>
            <div {...stylex.props(styles.sectionHeader)}>
              <span {...stylex.props(styles.sectionTitle)}>
                <Users size={13} />
                {t('bot.triggers.feishu.groupAuthTitle', 'Group Member Access')}
              </span>
              <div {...stylex.props(connectorStyles.chipRow)}>
                {allowedGroupIds.length > 0 ? (
                  <span
                    {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillSuccess)}
                  >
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
                  {...stylex.props(
                    connectorStyles.iconActionBtn,
                    connectorStyles.iconActionBordered
                  )}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </div>

            <span {...stylex.props(connectorStyles.fieldHint)}>
              {t(
                'bot.triggers.feishu.groupAuthHint',
                'You can always @mention this Bot in any group. Turn on a group below to let all members of that group @mention it too. Groups appear here automatically once @mentioned.'
              )}
            </span>

            {knownGroups.length === 0 ? (
              <span {...stylex.props(connectorStyles.fieldHint)}>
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
                    <div
                      key={group.chatId}
                      {...stylex.props(styles.identityRow, connectorStyles.subtleFill)}
                    >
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
                        disabled={saving || boundIdentityCount === 0}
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
          <div {...stylex.props(connectorStyles.sectionCard)}>
            <span {...stylex.props(styles.sectionTitle)}>
              <MessageSquare size={13} />
              {t('bot.triggers.feishu.activeConversations', 'Feishu Conversations')}
            </span>
            <div {...stylex.props(styles.identityList)}>
              {channelContexts.map((ctx) => (
                <div
                  key={ctx.contextSessionId}
                  {...stylex.props(styles.identityRow, connectorStyles.subtleInteractive)}
                >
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
                    {...stylex.props(
                      connectorStyles.iconActionBtn,
                      connectorStyles.iconActionBordered
                    )}
                  >
                    <RotateCcw size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div {...stylex.props(connectorStyles.footerBar, connectorStyles.footerBarBetween)}>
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

    await runWithSaving(onSavingChange, async () => {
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
    });
  };

  return (
    <>
      <div {...stylex.props(connectorStyles.bodyScroll)}>
        <div {...stylex.props(connectorStyles.formStack, styles.formStackCompact)}>
          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>
              {t('bot.triggers.feishu.regionLabel', 'Platform Region')}
            </span>
            <div {...stylex.props(connectorStyles.chipRow)}>
              <button
                type="button"
                onClick={() => setDomain('feishu')}
                {...stylex.props(
                  connectorStyles.selectChip,
                  domain === 'feishu' && connectorStyles.selectChipActive
                )}
              >
                {domain === 'feishu' ? <Check size={12} /> : null}
                {t('bot.triggers.feishu.regionFeishu', 'Feishu (open.feishu.cn)')}
              </button>
              <button
                type="button"
                onClick={() => setDomain('lark')}
                {...stylex.props(
                  connectorStyles.selectChip,
                  domain === 'lark' && connectorStyles.selectChipActive
                )}
              >
                {domain === 'lark' ? <Check size={12} /> : null}
                {t('bot.triggers.feishu.regionLark', 'Lark (open.larksuite.com)')}
              </button>
            </div>
          </div>

          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>App ID</span>
            <Input
              value={appId}
              onChange={(event) => setAppId(event.target.value)}
              placeholder="cli_xxxxxxxxxxxxx"
              autoComplete="off"
              data-testid="feishu-app-id-input"
            />
          </div>

          <div {...stylex.props(connectorStyles.fieldBlock)}>
            <span {...stylex.props(connectorStyles.fieldLabel)}>App Secret</span>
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
            <span {...stylex.props(connectorStyles.fieldHint)}>
              {t(
                'bot.triggers.feishu.secretLocalHint',
                'Stored only in this machine’s local credential vault; never synced to workspace storage.'
              )}
            </span>
          </div>

          <div {...stylex.props(styles.guideBox, connectorStyles.subtleFill)}>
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
              <code {...stylex.props(styles.guideCode)}>im:message.reactions:write_only</code>,{' '}
              <code {...stylex.props(styles.guideCode)}>im:resource</code>.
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

      <div {...stylex.props(connectorStyles.footerBar)}>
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

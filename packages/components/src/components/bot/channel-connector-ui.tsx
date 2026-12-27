import * as stylex from '@stylexjs/stylex';
import {
  createDefaultBotChannelSettings,
  getBotConnectionBoundIdentityCount,
  maskExternalId,
  type BotChannelContextSummary,
  type BotChannelGroupSessionScope,
  type BotChannelSettings,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotTriggerAction,
  type ChannelConnectorPluginManifest,
  type ConnectorConfigField,
  type ConnectorPluginManifest,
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
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatLocalizedRelativeTime } from '@/lib/format-relative-time';
import { toast } from '@/lib/toast';
import {
  connectorStyles,
  getStatusPillToneStyle,
  resolveConnectionStatus,
  resolveManifestText,
  runWithSaving,
} from './bot-connector-shared';

export interface SchemaDrivenChannelConnectFormProps {
  readonly manifest: ChannelConnectorPluginManifest;
  readonly botName: string;
  readonly existingConnection?: BotConnectionDoc;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onDispatchAction: (
    action: BotTriggerAction
  ) => Promise<SessionBotTriggersResponse | null>;
  readonly onConnected: (connectionId: string, info?: { readonly remoteBotName?: string }) => void;
  readonly onCancel: () => void;
}

export interface ChannelConnectionDetailViewProps {
  readonly connection: BotConnectionDoc;
  readonly manifest?: ConnectorPluginManifest;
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
  readonly onPaired?: (connectionId: string, info?: { readonly remoteBotName?: string }) => void;
  readonly onDeleted: () => void;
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
    fontSize: text.captionSize,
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
    fontVariantNumeric: 'tabular-nums',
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
    fontVariantNumeric: 'tabular-nums',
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
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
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

function SwitchSettingRow({
  label,
  hint,
  checked,
  disabled,
  onCheckedChange,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div {...stylex.props(styles.switchRow)}>
      <div {...stylex.props(styles.switchText)}>
        <span {...stylex.props(connectorStyles.fieldLabel)}>{label}</span>
        {hint ? <span {...stylex.props(connectorStyles.fieldHint)}>{hint}</span> : null}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        aria-label={label}
      />
    </div>
  );
}

function SelectableChip({
  label,
  active,
  disabled,
  onClick,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
      {...stylex.props(connectorStyles.selectChip, active && connectorStyles.selectChipActive)}
    >
      {active ? <Check size={12} /> : null}
      {label}
    </button>
  );
}

/**
 * Provider-agnostic connection detail view shared across all channel-capable connector plugins
 * (Feishu, Discord, and any future installed channel plugin).
 */
export function ChannelConnectionDetailView({
  connection,
  manifest,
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
  onPaired,
  onDeleted,
}: ChannelConnectionDetailViewProps) {
  const { t } = useTranslation();
  const [pairingCode, setPairingCode] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const providerLabel = manifest
    ? t(manifest.titleKey, manifest.defaultTitle)
    : connection.pluginId;
  const status = resolveConnectionStatus(connection, runtimeStatus, t);
  const statusTone = getStatusPillToneStyle(status.tone);
  const effectiveError = status.detail ?? runtimeStatus?.lastError ?? connection.lastError;
  const boundIdentityCount = getBotConnectionBoundIdentityCount(connection);
  const accountFieldLabel = manifest?.channelUi?.accountFieldLabel ?? 'Account';
  const currentGroupScope: BotChannelGroupSessionScope =
    connection.config.channel.groupSessionScope;
  const supportsThreads = manifest?.channelUi?.supportsThreads !== false;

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

  const allowedGroupIds = connection.config.channel.allowedGroupIds;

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
        t(
          'bot.triggers.channel.invalidCode',
          'Enter the 6-digit pairing code shown in {{provider}}.',
          {
            provider: providerLabel,
          }
        )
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
            'bot.triggers.channel.pairedToast',
            'Owner identity paired — you can now chat with this Bot in {{provider}}.',
            { provider: providerLabel }
          )
        );
        onPaired?.(connection.id, {
          remoteBotName: reply.remoteBotName ?? connection.remoteBotName,
        });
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
        toast.success(
          t('bot.triggers.channel.unboundToast', '{{provider}} identity unbound', {
            provider: providerLabel,
          })
        );
      }
    });

  const handleDisconnect = () =>
    runWithSaving(onSavingChange, async () => {
      const reply = await onDispatchAction({
        kind: 'connection_delete',
        connectionId: connection.id,
      });
      if (reply) {
        toast.success(
          t('bot.triggers.channel.disconnectedToast', '{{provider}} disconnected', {
            provider: providerLabel,
          })
        );
        onDeleted();
      }
    });

  const handleResetContext = (conversationKey: string) =>
    runWithSaving(onSavingChange, () =>
      onDispatchAction({
        kind: 'connection_reset_context',
        connectionId: connection.id,
        conversationKey,
      })
    );

  const handleRefresh = () => runWithSaving(setRefreshing, onRefreshStatus);

  const scopeOptions: ReadonlyArray<{
    readonly value: BotChannelGroupSessionScope;
    readonly label: string;
  }> = [
    { value: 'per_chat', label: t('bot.triggers.channel.scopePerChat', 'Per channel') },
    ...(supportsThreads
      ? [
          {
            value: 'per_thread' as const,
            label: t('bot.triggers.channel.scopePerThread', 'Per thread'),
          },
        ]
      : []),
    { value: 'per_user', label: t('bot.triggers.channel.scopePerUser', 'Per member') },
  ];

  const refreshButton = (
    <button
      type="button"
      disabled={refreshing || saving}
      onClick={() => void handleRefresh()}
      title={t('common.refresh', 'Refresh')}
      {...stylex.props(connectorStyles.iconActionBtn, connectorStyles.iconActionBordered)}
    >
      <RefreshCw size={13} />
    </button>
  );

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
              {refreshButton}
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
              {t('bot.triggers.channel.machineLabel', 'Host Machine')}
            </span>
            <span {...stylex.props(styles.metaVal)}>{machineName}</span>
            {connection.accountLabel || connection.remoteBotId ? (
              <>
                <span {...stylex.props(styles.metaKey)}>{accountFieldLabel}</span>
                <span {...stylex.props(styles.metaVal)}>
                  {connection.accountLabel || connection.remoteBotId}
                </span>
              </>
            ) : null}
            <span {...stylex.props(styles.metaKey)}>
              {t('bot.triggers.channel.accessScopeLabel', 'Access Scope')}
            </span>
            <span {...stylex.props(styles.metaVal)}>
              {allowedGroupIds.length > 0
                ? t(
                    'bot.triggers.channel.accessOwnerAndGroups',
                    'Owner + {{count}} authorized channel(s)',
                    { count: allowedGroupIds.length }
                  )
                : t('bot.triggers.channel.accessOwnerOnly', 'Owner only (paired identity)')}
            </span>
          </div>

          {effectiveError ? (
            <div {...stylex.props(styles.errorBanner, connectorStyles.dangerSurface)}>
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{effectiveError}</span>
            </div>
          ) : null}
        </div>

        <div {...stylex.props(connectorStyles.sectionCard)}>
          <div {...stylex.props(styles.sectionHeader)}>
            <span {...stylex.props(styles.sectionTitle)}>
              <KeyRound size={13} />
              {t('bot.triggers.channel.pairingTitle', 'Owner Identity Binding')}
            </span>
            {boundIdentityCount > 0 ? (
              <span
                {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillSuccess)}
              >
                <UserCheck size={11} />
                {t('bot.triggers.channel.pairedCount', '{{count}} bound', {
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
                  'bot.triggers.channel.pendingPairingNotice',
                  'Pending pairing from {{user}} · enter the 6-digit code sent in {{provider}}',
                  { user: pending.externalUserIdMasked, provider: providerLabel }
                )}
              </span>
            </div>
          ))}

          {boundIdentityCount === 0 ? (
            <span {...stylex.props(connectorStyles.fieldHint)}>
              {t(
                'bot.triggers.channel.pairingHint',
                'DM this bot in {{provider}} to receive a 6-digit pairing code, then enter it here.',
                { provider: providerLabel }
              )}
            </span>
          ) : null}

          <div {...stylex.props(styles.pairRow)}>
            <div {...stylex.props(styles.pairInput)}>
              <Input
                value={pairingCode}
                onChange={(event) => setPairingCode(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !saving &&
                    pairingCode.replace(/\s+/g, '').length >= 6
                  ) {
                    event.preventDefault();
                    void handleConfirmPairing();
                  }
                }}
                placeholder={t('bot.triggers.channel.pairingPlaceholder', '6-digit pairing code')}
                maxLength={12}
                inputMode="numeric"
                data-testid="channel-pairing-code-input"
              />
            </div>
            <Button
              variant="primary"
              disabled={saving || pairingCode.replace(/\s+/g, '').length < 6}
              onClick={() => void handleConfirmPairing()}
              data-testid="channel-pairing-confirm-btn"
            >
              {t('bot.triggers.channel.confirmPairing', 'Pair')}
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
                      {t('bot.triggers.channel.boundAt', 'Bound {{time}}', {
                        time: formatLocalizedRelativeTime(binding.boundAt, t, stableNow),
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleUnbind(binding.externalUserId)}
                    title={t('bot.triggers.channel.unbind', 'Unbind')}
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
          ) : null}
        </div>

        <div {...stylex.props(connectorStyles.sectionCard)}>
          <span {...stylex.props(styles.sectionTitle)}>
            <ShieldCheck size={13} />
            {t('bot.triggers.channel.settingsTitle', 'Channel Settings')}
          </span>

          <SwitchSettingRow
            label={t('bot.triggers.channel.enableDm', 'Receive Direct Messages')}
            checked={connection.config.channel.enableDm}
            disabled={saving}
            onCheckedChange={(checked) => void handleUpdateChannelSetting({ enableDm: checked })}
          />

          <SwitchSettingRow
            label={t('bot.triggers.channel.enableGroupAt', 'Receive Channel / Group @Mentions')}
            checked={connection.config.channel.enableGroupAt}
            disabled={saving}
            onCheckedChange={(checked) =>
              void handleUpdateChannelSetting({ enableGroupAt: checked })
            }
          />

          <SwitchSettingRow
            label={t('bot.triggers.channel.replyInOriginal', 'Reply to Original Message')}
            checked={connection.config.channel.replyToMessage}
            disabled={saving}
            onCheckedChange={(checked) =>
              void handleUpdateChannelSetting({ replyToMessage: checked })
            }
          />

          {connection.config.channel.enableGroupAt ? (
            <div {...stylex.props(connectorStyles.fieldBlock)}>
              <span {...stylex.props(connectorStyles.fieldLabel)}>
                {t('bot.triggers.channel.groupSessionScopeLabel', 'Group Context Isolation')}
              </span>
              <div {...stylex.props(connectorStyles.chipRow)}>
                {scopeOptions.map((opt) => (
                  <SelectableChip
                    key={opt.value}
                    label={opt.label}
                    active={currentGroupScope === opt.value}
                    disabled={saving}
                    onClick={() =>
                      void handleUpdateChannelSetting({ groupSessionScope: opt.value })
                    }
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>

        {connection.config.channel.enableGroupAt ? (
          <div {...stylex.props(connectorStyles.sectionCard)}>
            <div {...stylex.props(styles.sectionHeader)}>
              <span {...stylex.props(styles.sectionTitle)}>
                <Users size={13} />
                {t('bot.triggers.channel.groupAuthTitle', 'Channel / Group Member Access')}
              </span>
              <div {...stylex.props(connectorStyles.chipRow)}>
                {allowedGroupIds.length > 0 ? (
                  <span
                    {...stylex.props(connectorStyles.statusPill, connectorStyles.statusPillSuccess)}
                  >
                    {t('bot.triggers.channel.groupAuthCount', '{{count}} allowed', {
                      count: allowedGroupIds.length,
                    })}
                  </span>
                ) : null}
                {refreshButton}
              </div>
            </div>

            {knownGroups.length === 0 ? (
              <span {...stylex.props(connectorStyles.fieldHint)}>
                {t(
                  'bot.triggers.channel.groupAuthEmpty',
                  'No channels or groups detected yet — add this bot, @mention it once, then click Refresh.'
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
                            ? t('bot.triggers.channel.groupAuthStatusAllowed', 'All members')
                            : t('bot.triggers.channel.groupAuthStatusOwnerOnly', 'Owner only')}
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
              {t('bot.triggers.channel.activeConversations', '{{provider}} Conversations', {
                provider: providerLabel,
              })}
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
                      {t('bot.triggers.channel.contextMeta', '{{turns}} turns · {{time}}', {
                        turns: ctx.turnCount,
                        time: formatLocalizedRelativeTime(ctx.lastUsedAt, t, stableNow),
                      })}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleResetContext(ctx.conversationKey)}
                    title={t('bot.triggers.channel.resetContext', 'Start fresh conversation')}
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
          {t('bot.triggers.channel.disconnect', 'Disconnect')}
        </Button>
        <Button variant="ghost" disabled={saving} onClick={onEditCredentials}>
          <Pencil size={13} />
          {t('bot.triggers.channel.editCredentials', 'Edit Credentials')}
        </Button>
      </div>
    </>
  );
}

function buildInitialFieldValues(
  fields: readonly ConnectorConfigField[],
  existingSettings: Readonly<Record<string, string | number | boolean>> | undefined
): Record<string, string | boolean> {
  const initial: Record<string, string | boolean> = {};
  for (const field of fields) {
    const stored = existingSettings?.[field.key];
    switch (field.kind) {
      case 'boolean':
        initial[field.key] = typeof stored === 'boolean' ? stored : field.defaultValue;
        break;
      case 'select':
        initial[field.key] =
          typeof stored === 'string' ? stored : (field.defaultValue ?? field.options[0]!.value);
        break;
      case 'text':
        initial[field.key] = typeof stored === 'string' ? stored : (field.defaultValue ?? '');
        break;
    }
  }
  return initial;
}

/**
 * Schema-driven connection form that renders any channel connector plugin directly
 * from its narrowed `ChannelConnectorPluginManifest.channelUi` descriptor.
 */
export function SchemaDrivenChannelConnectForm({
  manifest,
  botName,
  existingConnection,
  saving,
  onSavingChange,
  onDispatchAction,
  onConnected,
  onCancel,
}: SchemaDrivenChannelConnectFormProps) {
  const { t } = useTranslation();
  const { configFields, secretFields, setupSteps } = manifest.channelUi;
  const providerLabel = t(manifest.titleKey, manifest.defaultTitle);

  const [configValues, setConfigValues] = useState<Record<string, string | boolean>>(() =>
    buildInitialFieldValues(configFields, existingConnection?.config.settings)
  );
  const [secretValues, setSecretValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const field of secretFields) init[field.key] = '';
    return init;
  });

  const handleConnect = async () => {
    const nextSettings: Record<string, string | number | boolean> = {};
    for (const field of configFields) {
      const raw = configValues[field.key];
      if (field.kind === 'boolean') {
        nextSettings[field.key] = Boolean(raw);
      } else {
        const cleaned = typeof raw === 'string' ? raw.trim() : '';
        if (field.required && !cleaned) {
          toast.error(
            t('bot.triggers.channel.requireField', 'Enter {{field}}.', {
              field: resolveManifestText(t, field.label, field.labelKey),
            })
          );
          return;
        }
        if (cleaned) {
          nextSettings[field.key] = cleaned;
        }
      }
    }

    const nextSecrets: Record<string, string> = {};
    for (const field of secretFields) {
      const cleaned = (secretValues[field.key] ?? '').trim();
      if (field.required && !existingConnection && !cleaned) {
        toast.error(
          t('bot.triggers.channel.requireField', 'Enter {{field}}.', {
            field: resolveManifestText(t, field.label, field.labelKey),
          })
        );
        return;
      }
      if (cleaned) {
        nextSecrets[field.key] = cleaned;
      }
    }

    await runWithSaving(onSavingChange, async () => {
      const reply = await onDispatchAction({
        kind: 'connection_upsert',
        payload: {
          ...(existingConnection
            ? {
                connectionId: existingConnection.id,
                ...(existingConnection.title ? { title: existingConnection.title } : {}),
              }
            : {}),
          enabled: true,
          config: {
            pluginId: manifest.id,
            settings: nextSettings,
            channel:
              existingConnection?.config.channel ??
              createDefaultBotChannelSettings({
                enableGroupAt: manifest.channelUi.defaultEnableGroupAt,
                groupSessionScope: manifest.channelUi.defaultGroupSessionScope,
              }),
          },
          ...(Object.keys(nextSecrets).length > 0 ? { secrets: nextSecrets } : {}),
        },
      });
      if (reply?.connectionId) {
        toast.success(
          t('bot.triggers.channel.connectedToast', '{{provider}} bot “{{name}}” connected', {
            provider: providerLabel,
            name: reply.remoteBotName || botName,
          })
        );
        onConnected(reply.connectionId, { remoteBotName: reply.remoteBotName });
      }
    });
  };

  return (
    <>
      <div {...stylex.props(connectorStyles.bodyScroll)}>
        <div {...stylex.props(connectorStyles.formStack, styles.formStackCompact)}>
          {configFields.map((field) => {
            const label = resolveManifestText(t, field.label, field.labelKey);
            const hint = field.hint ? resolveManifestText(t, field.hint, field.hintKey) : undefined;

            switch (field.kind) {
              case 'select': {
                const selected = String(configValues[field.key] ?? '');
                return (
                  <div key={field.key} {...stylex.props(connectorStyles.fieldBlock)}>
                    <span {...stylex.props(connectorStyles.fieldLabel)}>{label}</span>
                    <div {...stylex.props(connectorStyles.chipRow)}>
                      {field.options.map((opt) => (
                        <SelectableChip
                          key={opt.value}
                          label={resolveManifestText(t, opt.label, opt.labelKey)}
                          active={selected === opt.value}
                          onClick={() =>
                            setConfigValues((prev) => ({ ...prev, [field.key]: opt.value }))
                          }
                        />
                      ))}
                    </div>
                    {hint ? <span {...stylex.props(connectorStyles.fieldHint)}>{hint}</span> : null}
                  </div>
                );
              }
              case 'boolean':
                return (
                  <SwitchSettingRow
                    key={field.key}
                    label={label}
                    hint={hint}
                    checked={Boolean(configValues[field.key])}
                    disabled={saving}
                    onCheckedChange={(next) =>
                      setConfigValues((prev) => ({ ...prev, [field.key]: next }))
                    }
                  />
                );
              case 'text':
                return (
                  <div key={field.key} {...stylex.props(connectorStyles.fieldBlock)}>
                    <span {...stylex.props(connectorStyles.fieldLabel)}>{label}</span>
                    <Input
                      value={String(configValues[field.key] ?? '')}
                      onChange={(event) =>
                        setConfigValues((prev) => ({ ...prev, [field.key]: event.target.value }))
                      }
                      placeholder={
                        field.placeholder
                          ? resolveManifestText(t, field.placeholder, field.placeholderKey)
                          : ''
                      }
                      autoComplete="off"
                      data-testid={`${manifest.id}-field-${field.key}`}
                    />
                    {hint ? <span {...stylex.props(connectorStyles.fieldHint)}>{hint}</span> : null}
                  </div>
                );
            }
          })}

          {secretFields.map((field) => {
            const label = resolveManifestText(t, field.label, field.labelKey);
            const hint = field.hint ? resolveManifestText(t, field.hint, field.hintKey) : undefined;
            return (
              <div key={field.key} {...stylex.props(connectorStyles.fieldBlock)}>
                <span {...stylex.props(connectorStyles.fieldLabel)}>{label}</span>
                <Input
                  type="password"
                  value={secretValues[field.key] ?? ''}
                  onChange={(event) =>
                    setSecretValues((prev) => ({ ...prev, [field.key]: event.target.value }))
                  }
                  placeholder={
                    existingConnection
                      ? t(
                          'bot.triggers.channel.secretKeepPlaceholder',
                          'Leave blank to keep stored {{field}}',
                          { field: label }
                        )
                      : (field.placeholder ?? '••••••••••••••••')
                  }
                  autoComplete="new-password"
                  data-testid={`${manifest.id}-field-${field.key}`}
                />
                {hint ? <span {...stylex.props(connectorStyles.fieldHint)}>{hint}</span> : null}
              </div>
            );
          })}

          {setupSteps.length > 0 ? (
            <div {...stylex.props(styles.guideBox, connectorStyles.subtleFill)}>
              <span {...stylex.props(styles.guideTitle)}>
                {manifest.channelUi.setupTitle
                  ? resolveManifestText(
                      t,
                      manifest.channelUi.setupTitle,
                      manifest.channelUi.setupTitleKey
                    )
                  : t('bot.triggers.channel.setupTitle', '{{provider}} Setup Checklist', {
                      provider: providerLabel,
                    })}
              </span>
              {setupSteps.map((step, idx) => (
                <span key={`${idx}:${step.text}`}>
                  {idx + 1}. {resolveManifestText(t, step.text, step.textKey)}
                  {step.codes && step.codes.length > 0 ? (
                    <>
                      {' '}
                      {step.codes.map((code, cIdx) => (
                        <span key={code}>
                          {cIdx > 0 ? ', ' : ''}
                          <code {...stylex.props(styles.guideCode)}>{code}</code>
                        </span>
                      ))}
                    </>
                  ) : null}
                </span>
              ))}
            </div>
          ) : null}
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
          data-testid="channel-connect-submit"
        >
          {saving
            ? t('bot.triggers.channel.connecting', 'Connecting…')
            : t('bot.triggers.channel.testAndConnect', 'Test & Connect')}
        </Button>
      </div>
    </>
  );
}

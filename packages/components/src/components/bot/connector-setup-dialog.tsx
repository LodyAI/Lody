import * as stylex from '@stylexjs/stylex';
import {
  isChannelConnectorManifest,
  type ConnectorPluginId,
  type GenuiConnectorSetupRequest,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '@/hooks/use-poll';
import { useStableNow } from '@/hooks/use-stable-now';
import { connectorStyles } from './bot-connector-shared';
import { ChannelConnectionDetailView, SchemaDrivenChannelConnectForm } from './channel-connector-ui';
import { ConnectorBrandLogo } from './connector-brand-logo';
import { shouldPollBotConnection, useBotConnectorDaemonState } from './use-bot-connectors';

const STATUS_POLL_MS = 4_000;

export type ConnectorSetupCompletedEvent =
  | {
      readonly kind: 'connected';
      readonly pluginId: ConnectorPluginId;
      readonly connectionId: string;
      readonly remoteBotName?: string;
    }
  | {
      readonly kind: 'paired';
      readonly pluginId: ConnectorPluginId;
      readonly connectionId: string;
      readonly remoteBotName?: string;
    };

export interface ConnectorSetupDialogProps {
  readonly request: GenuiConnectorSetupRequest;
  readonly coordinatorSessionId: SessionId;
  readonly machineId: MachineId;
  readonly workspaceId: WorkspaceId;
  readonly botName: string;
  readonly machineName: string;
  readonly onClose: () => void;
  readonly onSetupCompleted?: (event: ConnectorSetupCompletedEvent) => void;
  readonly onOpenSession?: (sessionId: SessionId) => void;
}

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: 'min(82vh, 720px)',
    minHeight: 0,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    flexShrink: 0,
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  logoWrap: {
    width: 32,
    height: 32,
    borderRadius: radius.medium,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  titleGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
  },
  title: {
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    color: colors.label,
    margin: 0,
  },
  subtitle: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    margin: 0,
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  emptyState: {
    padding: space[6],
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    textAlign: 'center',
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
  },
});

/**
 * Trusted native dialog opened by the `lody.openConnectorSetup` GenUI host capability.
 * Keeps secret credential inputs and 6-digit pairing confirmation strictly inside native
 * React state -> authenticated `session/bot-triggers` IPC so secrets never touch GenUI state,
 * LLM prompts, or conversation history.
 *
 * Callers mount this dialog conditionally when a request is active (keyed by request) so
 * local editing state resets cleanly per invocation.
 */
export function ConnectorSetupDialog({
  request,
  coordinatorSessionId,
  machineId,
  workspaceId,
  botName,
  machineName,
  onClose,
  onSetupCompleted,
  onOpenSession,
}: ConnectorSetupDialogProps) {
  const { t } = useTranslation();
  const stableNow = useStableNow();
  const [saving, setSaving] = useState(false);
  const [editingCredentials, setEditingCredentials] = useState(false);

  const { state, initialLoading, manifestById, dispatchAction, refreshStatus } =
    useBotConnectorDaemonState({
      coordinatorSessionId,
      machineId,
      workspaceId,
      active: true,
    });

  const manifest = manifestById.get(request.pluginId);
  const channelManifest = isChannelConnectorManifest(manifest) ? manifest : undefined;

  const targetConnection = useMemo(() => {
    if (request.connectionId) {
      return state.connections.find(
        (item) => item.id === request.connectionId && item.pluginId === request.pluginId
      );
    }
    return state.connections.find((item) => item.pluginId === request.pluginId);
  }, [request.connectionId, request.pluginId, state.connections]);

  const showCredentialsForm =
    request.mode === 'credentials' || editingCredentials || !targetConnection;

  const targetRuntimeStatus = targetConnection
    ? state.runtimeById[targetConnection.id]
    : undefined;
  const shouldPoll =
    !initialLoading &&
    !showCredentialsForm &&
    Boolean(targetConnection) &&
    (request.mode === 'pairing' ||
      shouldPollBotConnection(targetConnection, targetRuntimeStatus, machineId));

  usePoll(shouldPoll, STATUS_POLL_MS, refreshStatus);

  const providerLabel = manifest ? t(manifest.titleKey, manifest.defaultTitle) : request.pluginId;
  const titleText = initialLoading
    ? request.mode === 'pairing'
      ? t('bot.triggers.channel.pairTitle', 'Pair {{provider}} Owner', {
          provider: providerLabel,
        })
      : request.mode === 'manage'
        ? t('bot.triggers.channel.manageTitle', 'Manage {{provider}}', {
            provider: providerLabel,
          })
        : t('bot.triggers.channel.connectTitle', 'Connect {{provider}}', {
            provider: providerLabel,
          })
    : showCredentialsForm
      ? targetConnection
        ? t('bot.triggers.channel.editTitle', 'Edit {{provider}} Credentials', {
            provider: providerLabel,
          })
        : t('bot.triggers.channel.connectTitle', 'Connect {{provider}}', {
            provider: providerLabel,
          })
      : request.mode === 'pairing'
        ? t('bot.triggers.channel.pairTitle', 'Pair {{provider}} Owner', {
            provider: providerLabel,
          })
        : t('bot.triggers.channel.manageTitle', 'Manage {{provider}}', {
            provider: providerLabel,
          });

  const subtitleText = t('bot.triggers.channel.setupDialogSubtitle', '{{bot}} · {{machine}}', {
    bot: botName,
    machine: machineName,
  });

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Content
        width="min(520px, 94vw)"
        padding="none"
        gap="none"
        closeButton={false}
        data-testid="connector-setup-dialog"
      >
        <div {...stylex.props(styles.shell)}>
          <div {...stylex.props(styles.header)}>
            <div {...stylex.props(styles.headerLeft)}>
              <div {...stylex.props(styles.logoWrap, connectorStyles.subtleFill)}>
                <ConnectorBrandLogo pluginId={request.pluginId} size={18} />
              </div>
              <div {...stylex.props(styles.titleGroup)}>
                <Dialog.Title xstyle={styles.title}>{titleText}</Dialog.Title>
                <Dialog.Description xstyle={styles.subtitle}>{subtitleText}</Dialog.Description>
              </div>
            </div>
            <Dialog.Close
              render={
                <Button variant="ghost" size="small" aria-label={t('common.close', 'Close')}>
                  <X size={15} />
                </Button>
              }
            />
          </div>

          <div {...stylex.props(styles.body)}>
            {!channelManifest ? (
              <div {...stylex.props(styles.emptyState)}>
                <span>
                  {t(
                    'bot.triggers.channel.unsupportedPlugin',
                    'Connector "{{pluginId}}" does not support interactive channel setup on this machine.',
                    { pluginId: request.pluginId }
                  )}
                </span>
                <Button variant="secondary" size="small" onClick={onClose}>
                  {t('common.close', 'Close')}
                </Button>
              </div>
            ) : initialLoading ? (
              <div {...stylex.props(styles.emptyState)} data-testid="connector-setup-loading">
                <span>{t('common.loading', 'Loading…')}</span>
              </div>
            ) : showCredentialsForm ? (
              <SchemaDrivenChannelConnectForm
                key={`${channelManifest.id}:${targetConnection?.id ?? 'new'}`}
                manifest={channelManifest}
                botName={botName}
                existingConnection={targetConnection}
                saving={saving}
                onSavingChange={setSaving}
                onDispatchAction={dispatchAction}
                onConnected={(connectionId, info) => {
                  onClose();
                  onSetupCompleted?.({
                    kind: 'connected',
                    pluginId: request.pluginId,
                    connectionId,
                    ...(info?.remoteBotName ? { remoteBotName: info.remoteBotName } : {}),
                  });
                }}
                onCancel={editingCredentials ? () => setEditingCredentials(false) : onClose}
              />
            ) : (
              <ChannelConnectionDetailView
                connection={targetConnection}
                manifest={channelManifest}
                runtimeStatus={targetRuntimeStatus}
                machineName={machineName}
                pendingPairings={state.pendingPairings.filter(
                  (item) => item.connectionId === targetConnection.id
                )}
                channelContexts={state.channelContexts.filter(
                  (item) => item.connectionId === targetConnection.id
                )}
                knownGroups={state.knownGroups.filter(
                  (item) => item.connectionId === targetConnection.id
                )}
                stableNow={stableNow}
                saving={saving}
                onSavingChange={setSaving}
                onDispatchAction={dispatchAction}
                onRefreshStatus={refreshStatus}
                onEditCredentials={() => setEditingCredentials(true)}
                onOpenSession={onOpenSession}
                onPaired={
                  request.mode === 'pairing'
                    ? (connectionId, info) => {
                        onClose();
                        onSetupCompleted?.({
                          kind: 'paired',
                          pluginId: request.pluginId,
                          connectionId,
                          ...(info?.remoteBotName ? { remoteBotName: info.remoteBotName } : {}),
                        });
                      }
                    : undefined
                }
                onDeleted={onClose}
              />
            )}
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

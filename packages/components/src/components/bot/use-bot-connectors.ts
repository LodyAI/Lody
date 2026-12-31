import {
  CONNECTOR_PLUGIN_CATALOG,
  getBotConnectionBoundIdentityCount,
  mergeConnectorPluginManifests,
  type BotChannelContextSummary,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotConnectorStatusSummary,
  type BotTriggerAction,
  type BotTriggerDoc,
  type ConnectorPluginId,
  type ConnectorPluginManifest,
  type MachineId,
  type SessionBotTriggersResponse,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { toast } from '@/lib/toast';

/**
 * Dispatches a Bot trigger/connector control action to the Bot's host machine via the
 * workspace runtime's plane-aware RPC bridge. Fails closed when no runtime is mounted so
 * remote Bot requests can never fall back to local Electron IPC.
 */
export async function sendBotTriggerControl(args: {
  readonly runtime: Pick<WorkspaceRuntime, 'requestMachineBotTriggers'> | null | undefined;
  readonly machineId: MachineId;
  readonly sessionId: SessionId;
  readonly action: BotTriggerAction;
}): Promise<SessionBotTriggersResponse> {
  if (!args.runtime) {
    return {
      type: 'session/bot-triggers_response',
      sessionId: args.sessionId,
      ok: false,
      error: 'Workspace runtime unavailable',
    };
  }
  return await args.runtime.requestMachineBotTriggers(args.machineId, {
    sessionId: args.sessionId,
    action: args.action,
  });
}

export interface BotConnectorDaemonState {
  readonly connectorsStatus: BotConnectorStatusSummary | null;
  readonly daemonPluginManifests: ConnectorPluginManifest[] | undefined;
  readonly lastCheckAtByTriggerId: Readonly<Record<string, number>>;
  readonly triggers: readonly BotTriggerDoc[];
  readonly connections: readonly BotConnectionDoc[];
  readonly runtimeById: Readonly<Record<string, BotConnectionRuntimeStatus>>;
  readonly pendingPairings: readonly BotConnectionPendingPairing[];
  readonly channelContexts: readonly BotChannelContextSummary[];
  readonly knownGroups: readonly BotConnectionGroupSummary[];
}

const EMPTY_BOT_CONNECTOR_DAEMON_STATE: BotConnectorDaemonState = {
  connectorsStatus: null,
  daemonPluginManifests: undefined,
  lastCheckAtByTriggerId: {},
  triggers: [],
  connections: [],
  runtimeById: {},
  pendingPairings: [],
  channelContexts: [],
  knownGroups: [],
};

function mergeDaemonReply(
  prev: BotConnectorDaemonState,
  reply: SessionBotTriggersResponse,
  mergeLastCheck: boolean
): BotConnectorDaemonState {
  return {
    connectorsStatus: reply.connectors ?? prev.connectorsStatus,
    daemonPluginManifests: reply.pluginManifests ?? prev.daemonPluginManifests,
    lastCheckAtByTriggerId: reply.lastCheckAtByTriggerId
      ? mergeLastCheck
        ? { ...prev.lastCheckAtByTriggerId, ...reply.lastCheckAtByTriggerId }
        : reply.lastCheckAtByTriggerId
      : prev.lastCheckAtByTriggerId,
    triggers: reply.triggers ?? prev.triggers,
    connections: reply.connections ?? prev.connections,
    runtimeById: reply.connectionRuntimeById ?? prev.runtimeById,
    pendingPairings: reply.pendingPairings ?? prev.pendingPairings,
    channelContexts: reply.channelContexts ?? prev.channelContexts,
    knownGroups: reply.knownGroups ?? prev.knownGroups,
  };
}

/**
 * True while a channel connection is awaiting owner pairing or completing an initial
 * transport handshake, so live status/pairing notices should be polled automatically.
 */
export function shouldPollBotConnection(
  connection: BotConnectionDoc | undefined,
  runtimeStatus: BotConnectionRuntimeStatus | undefined,
  machineId: MachineId | undefined
): boolean {
  if (!connection) return false;
  const boundCount = getBotConnectionBoundIdentityCount(connection);
  if (boundCount === 0) return true;
  if (
    machineId &&
    connection.machineId === machineId &&
    connection.boundIdentities.length < boundCount
  ) {
    return true;
  }
  const state = runtimeStatus?.state;
  return state === 'connecting' || state === 'reconnecting';
}

export interface UseBotConnectorDaemonStateOptions {
  readonly coordinatorSessionId: SessionId;
  readonly machineId: MachineId | undefined;
  readonly workspaceId: WorkspaceId | string | null | undefined;
  readonly active?: boolean;
}

export interface UseBotConnectorDaemonStateResult {
  readonly state: BotConnectorDaemonState;
  readonly initialLoading: boolean;
  readonly effectiveCatalog: readonly ConnectorPluginManifest[];
  readonly manifestById: ReadonlyMap<ConnectorPluginId, ConnectorPluginManifest>;
  readonly dispatchAction: (action: BotTriggerAction) => Promise<SessionBotTriggersResponse | null>;
  readonly refreshStatus: () => Promise<void>;
}

/**
 * Shared client state and IPC controller for `session/bot-triggers` daemon operations.
 * Owns atomic state resets across scope changes, epoch fencing against stale replies,
 * silent status polling, and consistent mutation error reporting.
 */
export function useBotConnectorDaemonState({
  coordinatorSessionId,
  machineId,
  workspaceId,
  active = true,
}: UseBotConnectorDaemonStateOptions): UseBotConnectorDaemonStateResult {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const [state, setState] = useState<BotConnectorDaemonState>(EMPTY_BOT_CONNECTOR_DAEMON_STATE);
  const [initialLoading, setInitialLoading] = useState<boolean>(
    () => Boolean(active && workspaceId && machineId)
  );
  const scopeEpochRef = useRef(0);

  const applyReply = useCallback((reply: SessionBotTriggersResponse, mergeLastCheck: boolean) => {
    setState((prev) => mergeDaemonReply(prev, reply, mergeLastCheck));
  }, []);

  const refreshStatus = useCallback(async (): Promise<void> => {
    if (!workspaceId || !machineId) return;
    const epoch = scopeEpochRef.current;
    try {
      const reply = await sendBotTriggerControl({
        runtime,
        machineId,
        sessionId: coordinatorSessionId,
        action: { kind: 'status' },
      });
      if (scopeEpochRef.current !== epoch) return;
      if (reply.ok) {
        applyReply(reply, false);
      }
    } catch {
      // Ignore transient daemon status poll failures.
    }
  }, [applyReply, coordinatorSessionId, machineId, runtime, workspaceId]);

  const dispatchAction = useCallback(
    async (action: BotTriggerAction): Promise<SessionBotTriggersResponse | null> => {
      if (!workspaceId || !machineId) {
        toast.error(t('bot.triggers.daemonUnavailable', 'Local daemon unavailable'));
        return null;
      }
      const epoch = scopeEpochRef.current;
      const errorTitle =
        action.kind === 'connection_pair_confirm'
          ? t('bot.triggers.channel.pairingFailed', 'Pairing failed')
          : t('bot.triggers.saveError', 'Failed to save connector');
      try {
        const reply = await sendBotTriggerControl({
          runtime,
          machineId,
          sessionId: coordinatorSessionId,
          action,
        });
        if (!reply.ok) {
          toast.error(errorTitle, { description: reply.error });
          return null;
        }
        if (scopeEpochRef.current === epoch) {
          applyReply(reply, true);
        }
        return reply;
      } catch (error) {
        toast.error(errorTitle, {
          description: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
    [applyReply, coordinatorSessionId, machineId, runtime, t, workspaceId]
  );

  // Reset daemon snapshot atomically whenever the target bot/machine/workspace changes.
  useEffect(() => {
    scopeEpochRef.current += 1;
    setState(EMPTY_BOT_CONNECTOR_DAEMON_STATE);
    return () => {
      scopeEpochRef.current += 1;
    };
  }, [coordinatorSessionId, machineId, workspaceId]);

  // Perform the initial status load whenever active in a valid scope.
  useEffect(() => {
    if (!active || !workspaceId || !machineId) {
      setInitialLoading(false);
      return;
    }
    const epoch = scopeEpochRef.current;
    setInitialLoading(true);
    void refreshStatus().finally(() => {
      if (scopeEpochRef.current === epoch) {
        setInitialLoading(false);
      }
    });
  }, [active, machineId, refreshStatus, workspaceId]);

  const effectiveCatalog = useMemo<readonly ConnectorPluginManifest[]>(
    () => mergeConnectorPluginManifests(state.daemonPluginManifests, CONNECTOR_PLUGIN_CATALOG),
    [state.daemonPluginManifests]
  );

  const manifestById = useMemo(
    () => new Map<ConnectorPluginId, ConnectorPluginManifest>(effectiveCatalog.map((m) => [m.id, m])),
    [effectiveCatalog]
  );

  return {
    state,
    initialLoading,
    effectiveCatalog,
    manifestById,
    dispatchAction,
    refreshStatus,
  };
}

import {
  getAcpCapabilityCacheKey,
  resolveEffectiveSteerConfigPolicy,
  resolveSessionAcpRuntimeConfig,
  resolveSessionConversationConfig,
  resolveSessionConversationSourceFence,
  type AgentConfigId,
  type SessionMeta,
} from '@lody/shared';
import { useMemo } from 'react';
import type { SessionDocState, WorkspaceRuntime } from '@/atoms/runtime';
import { getSessionRunConfigDraftTargetKey } from '@/atoms/session-run-config-drafts';
import { resolveNativeSteerSupport } from '@/components/sessions/message-queue/queued-message-steer';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '@/hooks/use-acp-session-config-selection';
import { useSessionAcpSelectorContext } from '@/hooks/use-session-acp-selector-context';
import type { SessionActions } from '@/hooks/use-session-actions';
import { useSessionAgentSwitch } from '@/hooks/use-session-agent-switch';
import { useSessionPendingConfig } from '@/hooks/use-session-pending-config';
import {
  collectConversationConfigSources,
  resolveInFlightTurnAgentConfigId,
  type ConversationView,
} from '@/lib/conversation-view';
import { encryptedRemoteSteerAvailable } from '@/lib/encrypted-machine-controls';
import { toast } from '@/lib/toast';

/** Inputs for resolving an existing session's effective run config, selectors, and steer support. */
export interface UseSessionRunConfigOptions {
  session: Pick<
    SessionMeta,
    | 'id'
    | 'machineId'
    | 'agentConfigId'
    | 'cliType'
    | 'agentType'
    | 'acpSessionId'
    | 'isArchived'
    | 'lastMissingHistoryUserMsgId'
    | 'missingHistoryUserMsgIds'
  >;
  sessionDoc: Pick<SessionDocState, 'mq' | 'acpRuntimeConfig'> | null | undefined;
  conversationView: ConversationView | null | undefined;
  conversationVersion: number;
  sessionTailFrom: number;
  documentReady: boolean;
  runtime:
    | Pick<
        WorkspaceRuntime,
        'accountId' | 'workspaceId' | 'pendingSends' | 'contentMode' | 'protectedRpcAvailable'
      >
    | null
    | undefined;
  updateSessionMetadata: SessionActions['updateSessionMetadata'];
  isChildSession?: boolean;
  /** Allows changing the session's agent metadata while the conversation is still empty (e.g. child tabs). */
  allowEmptyAgentSelection?: boolean;
  selectionEnabled?: boolean;
  allowNativeSteer?: boolean;
}

/** Shared native-steer support derivation used by ordinary and Bot composers. */
export function resolveSessionNativeSteerSupport(args: {
  readonly agentConfigId: AgentConfigId | null | undefined;
  readonly sessionMachine: ReturnType<typeof useSessionAcpSelectorContext>['sessionMachine'];
  readonly capabilityAuthority: Parameters<typeof resolveNativeSteerSupport>[0];
  readonly runtime:
    | Pick<WorkspaceRuntime, 'contentMode' | 'protectedRpcAvailable'>
    | null
    | undefined;
  readonly allowNativeSteer: boolean;
  readonly switchesCommittedAgent?: boolean;
}) {
  const steerCapability = args.agentConfigId
    ? args.sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(args.agentConfigId)]
    : undefined;
  // Encrypted remote machines cannot take ordinary RPC, but `session/steer`
  // rides the signed feature channel once this host has encrypted RPC ready
  // and the machine advertises `e2eeRemoteControl`.
  const steerAllowed =
    args.allowNativeSteer ||
    encryptedRemoteSteerAvailable({
      contentMode: args.runtime?.contentMode,
      protectedRpcAvailable: args.runtime?.protectedRpcAvailable,
      machine: args.sessionMachine,
    });
  return !args.switchesCommittedAgent && steerAllowed
    ? resolveNativeSteerSupport(args.capabilityAuthority, steerCapability)
    : 'unknown';
}

/**
 * Derives durable and pending-send run config, mid-session agent-switch state,
 * draft-backed ACP config selection, selector options, and native steer support
 * for a mounted conversation surface.
 */
export function useSessionRunConfig({
  session,
  sessionDoc,
  conversationView,
  conversationVersion,
  sessionTailFrom,
  documentReady,
  runtime,
  updateSessionMetadata,
  isChildSession = false,
  allowEmptyAgentSelection = isChildSession,
  selectionEnabled = true,
  allowNativeSteer = true,
}: UseSessionRunConfigOptions) {
  const conversationConfigSources = useMemo(
    () =>
      conversationView ? collectConversationConfigSources(conversationView, sessionTailFrom) : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversationVersion, conversationView, sessionTailFrom]
  );
  const durableConversationConfig = useMemo(
    () => resolveSessionConversationConfig(conversationConfigSources, sessionDoc?.mq ?? []),
    [conversationConfigSources, sessionDoc?.mq]
  );
  const durableConversationSourceFence = useMemo(
    () => resolveSessionConversationSourceFence(conversationConfigSources, sessionDoc?.mq ?? []),
    [conversationConfigSources, sessionDoc?.mq]
  );
  const {
    config: sessionConversationConfig,
    sourceFence: sessionConversationSourceFence,
    hasPendingConfig,
  } = useSessionPendingConfig({
    sessionId: session.id,
    pendingSends: runtime?.pendingSends,
    history: conversationView,
    config: durableConversationConfig,
    sourceFence: durableConversationSourceFence,
    documentReady,
  });
  const sessionRuntimeConfig = useMemo(
    () =>
      resolveSessionAcpRuntimeConfig(
        conversationConfigSources,
        sessionDoc?.mq ?? [],
        sessionDoc?.acpRuntimeConfig
      ),
    [sessionDoc?.acpRuntimeConfig, conversationConfigSources, sessionDoc?.mq]
  );

  const sessionHistoryLength = conversationView?.turnCount ?? 0;
  const isEmptyConversation = documentReady && sessionHistoryLength === 0;
  const inFlightHistoryAgentConfigId = useMemo(
    () =>
      conversationView ? resolveInFlightTurnAgentConfigId(conversationView, session) : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversationVersion, conversationView, session]
  );

  const agentSwitch = useSessionAgentSwitch({
    session,
    pendingSendAgentConfigId: hasPendingConfig
      ? sessionConversationConfig.agentConfigId
      : undefined,
    mq: sessionDoc?.mq,
    inFlightHistoryAgentConfigId,
    hasPendingConfig,
    conversationConfig: sessionConversationConfig,
    sessionRuntimeConfig,
    sessionRuntimeAvailableCommands: sessionDoc?.acpRuntimeConfig?.availableCommands,
    isEmptyConversation,
    allowEmptyAgentSelection,
    hasRuntime: Boolean(runtime),
    onUpdateEmptyAgent: (config) => {
      void updateSessionMetadata(session.id, {
        agentConfigId: config.id,
        cliType: config.cliType,
        agentType: config.agentType,
      } as Partial<SessionMeta>).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error))
      );
    },
  });
  const {
    switchesCommittedAgent,
    activeTarget: {
      agentConfigId: effectiveAgentConfigId,
      cliType: effectiveCliType,
      agentType: effectiveAgentType,
    },
  } = agentSwitch;

  const sessionConversationConfigRevision = `${session.id}:${
    sessionConversationSourceFence.currentTurnKey ?? ''
  }`;
  const sessionRunConfigTargetKey = getSessionRunConfigDraftTargetKey({
    agentConfigId: effectiveAgentConfigId,
    cliType: effectiveCliType,
    agentType: effectiveAgentType,
  });

  const {
    selection: sessionConfigSelection,
    candidates: sessionConfigCandidates,
    hasUserEdits: sessionRunConfigHasUserEdits,
    selectMode,
    selectModel,
    selectConfigOption,
    captureForSend: captureRunConfigForSend,
  } = useAcpSessionConfigSelectionState({
    enabled: selectionEnabled && (documentReady || hasPendingConfig),
    targetKey: sessionRunConfigTargetKey,
    preferenceRevision: sessionConversationConfigRevision,
    preferences: agentSwitch.preferences,
    runtimePreferences: agentSwitch.runtimePreferences,
    storage: {
      kind: 'session-draft',
      scope:
        runtime?.accountId && runtime.workspaceId
          ? {
              accountId: runtime.accountId,
              workspaceId: runtime.workspaceId,
              sessionId: session.id,
            }
          : undefined,
    },
  });

  const {
    availableCommands,
    capabilityAuthority,
    defaultModeId,
    machineFlockRows,
    modeOptions,
    selectorOptions,
    sessionMachine,
  } = useSessionAcpSelectorContext({
    machineId: session.machineId,
    configId: effectiveAgentConfigId,
    cliType: effectiveCliType,
    agentType: effectiveAgentType,
    selectedModeId: sessionConfigCandidates.modeId,
    selectedModelId: sessionConfigCandidates.modelId,
    configOptionValues: sessionConfigCandidates.configOptionValues,
    sessionCommands: agentSwitch.sessionCommands,
  });

  const nativeSteerSupport = resolveSessionNativeSteerSupport({
    agentConfigId: effectiveAgentConfigId,
    sessionMachine,
    capabilityAuthority,
    runtime,
    allowNativeSteer,
    switchesCommittedAgent,
  });
  const steerConfigPolicy = resolveEffectiveSteerConfigPolicy(
    effectiveAgentConfigId
      ? sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(effectiveAgentConfigId)]
      : undefined
  );

  const {
    selectedModeId,
    selectedModelId,
    modelOptions,
    configOptionValues,
    configOptionSelectors,
  } = useResolvedAcpSessionConfigSelection(sessionConfigSelection, selectorOptions, {
    cliType: effectiveCliType,
    agentType: effectiveAgentType,
  });

  return {
    agentSwitch,
    availableCommands,
    capabilityAuthority,
    captureRunConfigForSend,
    configOptionSelectors,
    configOptionValues,
    defaultModeId,
    hasPendingConfig,
    isEmptyConversation,
    machineFlockRows,
    modeOptions,
    modelOptions,
    nativeSteerSupport,
    steerConfigPolicy,
    selectConfigOption,
    selectMode,
    selectModel,
    selectedModeId,
    selectedModelId,
    sessionConversationConfig,
    sessionConversationSourceFence,
    sessionHistoryLength,
    sessionMachine,
    sessionRunConfigHasUserEdits,
    sessionRunConfigTargetKey,
  };
}

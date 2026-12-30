import { themeColors } from '../../style/theme-colors.stylex';

const draftStyles = stylex.create({
  root: {
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
  },
  body: {
    position: 'relative',
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    backgroundColor: themeColors.background,
  },
});
import { snapshotAgentRole, type McpServerId } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtomValue } from 'jotai';
import type {
  AcpConfigOptionValue,
  AgentRole,
  AgentRoleId,
  BuiltinRuntimeOverrides,
  CustomAcpLaunchSpec,
  CommentReferencePayload,
  LineChange,
  SessionId,
  SessionMeta,
  SessionInputBlock,
  SessionTurnInputConfig,
} from '@lody/shared';
import {
  buildSessionTurnInputConfig,
  extractPromptPreviewFromInputBlocks,
  getMachineFlockLocalProjects,
  isAcpPlanModeConfigOption,
  resolveSessionConversationConfig,
} from '@lody/shared';

import { getAllAgentConfigAtom } from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { localHomeDirAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { sessionProjectMemberSelectionAtomFamily } from '@/atoms/session-project-member-selection';
import {
  extractIssuePRMentionsFromText,
  useKnownIssuePrItems,
} from '@/components/mentions/issue-pr-hash-mention';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
import { resolveSessionRateLimits } from '@/lib/session-usage';
import { useResolvedTheme } from '../../theme-provider';
import {
  SessionChatInputArea,
  type SessionChatInputAreaHandle,
  type SessionSendMessageOptions,
} from './session-chat-input-area';
import { useSessionAcpSelectorContext } from '@/hooks/use-session-acp-selector-context';
import { useIsMobile } from '@/hooks/use-mobile';
import { getSessionGitHubState } from '@/lib/session-github-state';
import { resolveSessionRepoIdentity } from '@/lib/session-repo';
import {
  resolveMachineDotlodyPath,
  resolveSessionWorkspacePath,
} from '@/lib/session-workspace-path';
import type { AgentSelection } from '@/components/shared/agent-selector';
import type { ComposerAgentState } from '@/lib/session-agent-switch';
import { buildDraftSessionAgentRolePatch, type DraftSessionTab } from '@/lib/session-draft-tabs';
import { readAgentStartDefaults } from '@/lib/local-storage-cache';
import {
  isThoughtLevelSelector,
  type AcpBooleanConfigOptionSelector,
  type AcpConfigOptionSelector,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '@/hooks/use-acp-session-config-selection';
import {
  filterAcpSessionConfigOptionValues,
  overlayFlatAcpSessionConfigPreferences,
} from '@/lib/acp-session-config-selection';
import { useComposerCycleCommands } from '@/hooks/use-composer-cycle-commands';
import { ChildTabEmptyState } from './child-tab-empty-state';
import { SessionInfoBar } from './session-info-bar';
import { resolveSessionInfoBarContext } from './session-info-action-state';
import {
  buildSessionProjectMemberRows,
  resolveSessionProjectMemberRow,
} from '@/lib/session-project-members';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useConversationTail, useConversationVersion } from '@/hooks/use-conversation-view';
import { collectConversationConfigSources } from '@/lib/conversation-view';
import {
  buildComposerAgentRoleItems,
  isComposerAgentRoleApplied,
  resolvePendingAgentRoleSelection,
} from '@/lib/composer-agent-roles';
import {
  useAgentRoleAvailability,
  useWorkspaceAgentRoles,
} from '@/hooks/use-workspace-agent-roles';
import type { SessionAgentRoleControl } from '@/hooks/use-session-agent-role';

const areConfigOptionValuesEqual = (
  left?: Record<string, AcpConfigOptionValue>,
  right?: Record<string, AcpConfigOptionValue>
): boolean => {
  const leftEntries = Object.entries(left ?? {});
  const rightEntries = Object.entries(right ?? {});
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }
  return leftEntries.every(([key, value]) => right?.[key] === value);
};

export type DraftSessionSendPayload = {
  attachments?: SessionAttachmentDraft[];
  draftId: DraftSessionTab['id'];
  sessionId: SessionId;
  /** Authored user input for visible history, analytics, and draft titles (`inputConfig.prompt` holds composed execution text). */
  inputBlocks: SessionInputBlock[];
  preservedInputText?: string;
  agentConfigId?: DraftSessionTab['agentConfigId'];
  /** Role provenance frozen with the child Session, when the Role still applies. */
  agentRoleId?: DraftSessionTab['agentRoleId'];
  agentRoleRevision?: number;
  cliType: DraftSessionTab['cliType'];
  agentType: DraftSessionTab['agentType'];
  /** Launch spec resolved from the selected agent config for `cliType: 'custom'`. */
  customAcp?: CustomAcpLaunchSpec;
  /** Runtime binary override resolved from the selected builtin agent config. */
  runtimeOverrides?: BuiltinRuntimeOverrides;
  /** Analytics-only; the dispatched values live in `inputConfig`. */
  configOptionSelectors?: AcpConfigOptionSelector[];
  /**
   * Complete first-turn input config, built by the composer that owns the
   * selections. The parent accepts the session with this turn as one unit
   * (`startSession`), so prompt/mode/model/config values must be read from
   * here, never carried or reconstructed separately.
   */
  inputConfig: SessionTurnInputConfig;
  /** Runs after durable acceptance, before promoting the child composer. */
  onAccepted?: () => void;
};

export interface DraftSessionChatInterfaceProps {
  draft: DraftSessionTab;
  parentSession: SessionMeta;
  isRepoPublic?: boolean;
  isRepoLinked?: boolean;
  changesDiffStat?: LineChange | null;
  onOpenAllChanges?: () => void;
  commandsEnabled?: boolean;
  onDraftChange: (draftId: DraftSessionTab['id'], patch: Partial<DraftSessionTab>) => void;
  onSendDraft: (payload: DraftSessionSendPayload) => Promise<boolean>;
  onCommentReferencesChange?: (references: CommentReferencePayload[]) => void;
}

export type DraftSessionChatInterfaceHandle = {
  focusInput: () => void;
  addCommentReference: (reference: CommentReferencePayload) => boolean;
  insertSessionMention: (
    sessionId: string,
    options?: { at?: number; replaceEnd?: number }
  ) => boolean;
};

export const DraftSessionChatInterface = memo(
  forwardRef<DraftSessionChatInterfaceHandle, DraftSessionChatInterfaceProps>(
    function DraftSessionChatInterface(
      {
        draft,
        parentSession,
        isRepoPublic,
        isRepoLinked,
        changesDiffStat,
        onOpenAllChanges,
        commandsEnabled = true,
        onDraftChange,
        onSendDraft,
        onCommentReferencesChange,
      },
      ref
    ) {
      const resolvedTheme = useResolvedTheme();
      const isDark = resolvedTheme === 'dark';
      const isMobile = useIsMobile();
      const localMachineId = useAtomValue(localMachineIdAtom);
      const localHomeDir = useAtomValue(localHomeDirAtom);
      const inputAreaRef = useRef<SessionChatInputAreaHandle>(null);
      const sessionConfigTargetKey = `${draft.id}:${draft.agentConfigId ?? ''}:${draft.cliType}:${draft.agentType}`;
      const agentConfigs = useAtomValue(getAllAgentConfigAtom);
      const { roles: workspaceAgentRoles } = useWorkspaceAgentRoles();
      const { resolve: resolveAgentRoleAvailability } =
        useAgentRoleAvailability(workspaceAgentRoles);
      /* A blank child tab is still a new Session. Offer every Role bound to
         the parent workspace's machine, just as Chat Landing does for its
         selected machine; the Role itself may choose a different Agent type. */
      const composerAgentRoleItems = useMemo(
        () =>
          buildComposerAgentRoleItems({
            roles: workspaceAgentRoles,
            machineId: parentSession.machineId,
            agentConfigs,
            resolveAvailability: resolveAgentRoleAvailability,
          }),
        [agentConfigs, parentSession.machineId, resolveAgentRoleAvailability, workspaceAgentRoles]
      );
      const [agentRolePreferenceToken, setAgentRolePreferenceToken] = useState(0);
      /* The draft stores the Role's identity, not a captured copy. Edits bump
         its revision and re-seed the composer; deletion simply stops resolving.
         A preference only applies while the draft remains on the exact Agent
         Config that Role binds. */
      const agentRolePreference = useMemo(() => {
        if (!draft.agentRoleId || !draft.agentConfigId) return null;
        const item = composerAgentRoleItems.find((entry) => entry.role.id === draft.agentRoleId);
        if (!item || item.availability.kind !== 'available') return null;
        return item.role.agentConfigId === draft.agentConfigId ? item.role : null;
      }, [composerAgentRoleItems, draft.agentConfigId, draft.agentRoleId]);
      const docMetaCacheReady = useAtomValue(docMetaCacheReadyAtom);
      // A blank tab creates a new Session in the parent's project, so it starts
      // from that project's defaults; the first turn records the selection.
      const mcpSelection = useSessionMcpSelection(undefined, {
        scopeKey: draft.id,
        defaultsTarget: { project: parentSession.project, machineId: parentSession.machineId },
      });
      const acceptMcpSend = mcpSelection.acceptSend;
      // Same resolution the composer uses: a local project may carry its repo
      // only in project.githubRepoFullName, not in repoFullName.
      const parentRepoIdentity = resolveSessionRepoIdentity(
        parentSession.project,
        parentSession.repoFullName
      );
      const parentRepoFullName =
        parentRepoIdentity?.provider === 'github' ? parentRepoIdentity.fullName : '';
      const issuePrRepoFullName =
        parentSession.project?.kind === 'local'
          ? isRepoLinked
            ? parentRepoFullName || undefined
            : undefined
          : isRepoLinked === false
            ? undefined
            : parentRepoFullName || undefined;
      const { knownItems: knownIssuePrItems } = useKnownIssuePrItems(
        issuePrRepoFullName,
        isRepoPublic
      );
      const {
        doc: parentSessionDoc,
        history: parentConversation,
        ready: parentSessionDocReady,
      } = useSessionDoc(parentSession.id);
      // The latest user turn's config plus every older user turn's shallow
      // role selection — what the resolver needs, without hydrating the parent.
      const { from: parentTailFrom } = useConversationTail(parentConversation, {
        extendToLastUserTurn: true,
      });
      const parentConversationVersion = useConversationVersion(parentConversation);
      const parentConversationConfig = useMemo(
        () =>
          resolveSessionConversationConfig(
            parentConversation
              ? collectConversationConfigSources(parentConversation, parentTailFrom)
              : [],
            parentSessionDoc.mq
          ),
        // `parentConversationVersion` is the change signal for the view's contents.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [parentConversation, parentConversationVersion, parentTailFrom, parentSessionDoc.mq]
      );
      const preferAgentDefaults =
        draft.agentConfigId !== undefined && draft.agentConfigId !== parentSession.agentConfigId;
      const draftAgentDefaults = useMemo(
        () =>
          preferAgentDefaults && draft.agentConfigId
            ? readAgentStartDefaults(
                agentConfigs.find((config) => config.id === draft.agentConfigId)
              )
            : null,
        [agentConfigs, draft.agentConfigId, preferAgentDefaults]
      );
      const preferredSessionConfig = useMemo(() => {
        if (agentRolePreference) {
          return { ...agentRolePreference.runConfig, preserveUnlistedModel: true };
        }
        return overlayFlatAcpSessionConfigPreferences(
          preferAgentDefaults ? draftAgentDefaults : parentConversationConfig,
          {
            modeId: draft.modeId,
            modelId: draft.modelId,
            configOptionValues: draft.configOptionValues,
          }
        );
      }, [
        agentRolePreference,
        draft.configOptionValues,
        draft.modeId,
        draft.modelId,
        draftAgentDefaults,
        parentConversationConfig,
        preferAgentDefaults,
      ]);
      const sessionConfigPreferenceRevision = agentRolePreference
        ? `${sessionConfigTargetKey}:role:${agentRolePreference.id}:${agentRolePreference.revision}:${agentRolePreferenceToken}`
        : `${sessionConfigTargetKey}:${parentConversationConfig.sourceConfigKey ?? ''}`;
      /* No effects: user edits are the only stored selection state; the
         effective values derive per render. Candidates feed the capability
         lookup so the catalog can depend on the selection without feeding
         back into it. */
      const {
        selection: sessionConfigSelection,
        candidates: sessionConfigCandidates,
        appliedTargetKey: appliedSessionConfigTargetKey,
        appliedPreferenceRevision: appliedSessionConfigPreferenceRevision,
        selectMode,
        selectModel,
        selectConfigOption,
      } = useAcpSessionConfigSelectionState({
        enabled: parentSessionDocReady,
        targetKey: sessionConfigTargetKey,
        preferenceRevision: sessionConfigPreferenceRevision,
        preferences: preferredSessionConfig,
      });
      const { availableCommands, machineFlockRows, modeOptions, selectorOptions, sessionMachine } =
        useSessionAcpSelectorContext({
          machineId: parentSession.machineId,
          configId: draft.agentConfigId,
          cliType: draft.cliType,
          agentType: draft.agentType,
          selectedModeId: sessionConfigCandidates.modeId,
          selectedModelId: sessionConfigCandidates.modelId,
          configOptionValues: sessionConfigCandidates.configOptionValues,
        });
      const {
        selectedModeId,
        selectedModelId,
        modelOptions,
        configOptionValues,
        configOptionSelectors,
      } = useResolvedAcpSessionConfigSelection(sessionConfigSelection, selectorOptions, {
        cliType: draft.cliType,
        agentType: draft.agentType,
      });
      const dispatchConfigOptionValues = useMemo(
        () =>
          filterAcpSessionConfigOptionValues(configOptionValues, configOptionSelectors, {
            preserveUnlistedModel: selectorOptions.capabilityAuthority === 'authoritative',
            preserveUnlistedPerModelValues: selectorOptions.capabilityAuthority === 'authoritative',
          }),
        [configOptionValues, configOptionSelectors, selectorOptions.capabilityAuthority]
      );
      const thinkEffortSelector = useMemo(
        () =>
          configOptionSelectors.find(
            (selector): selector is AcpSelectConfigOptionSelector =>
              selector.type === 'select' && isThoughtLevelSelector(selector)
          ),
        [configOptionSelectors]
      );
      const thinkEffortCurrent = thinkEffortSelector
        ? configOptionValues[thinkEffortSelector.configId]
        : undefined;
      const planModeSelector = useMemo(
        () =>
          configOptionSelectors.find(
            (selector): selector is AcpBooleanConfigOptionSelector =>
              selector.type === 'boolean' &&
              isAcpPlanModeConfigOption({ id: selector.configId, category: selector.category })
          ),
        [configOptionSelectors]
      );
      useComposerCycleCommands({
        enabled: commandsEnabled,
        plan: planModeSelector
          ? {
              current:
                typeof configOptionValues[planModeSelector.configId] === 'boolean'
                  ? (configOptionValues[planModeSelector.configId] as boolean)
                  : planModeSelector.currentValue,
              onSelect: (value) => selectConfigOption(planModeSelector.configId, value),
            }
          : null,
        mode: {
          values: modeOptions.map((option) => option.value),
          current: selectedModeId,
          onSelect: selectMode,
        },
        model: {
          values: modelOptions.map((option) => option.value),
          current: selectedModelId,
          onSelect: selectModel,
        },
        thinkEffort: thinkEffortSelector
          ? {
              values: thinkEffortSelector.options.map((option) => option.value),
              current:
                typeof thinkEffortCurrent === 'string'
                  ? thinkEffortCurrent
                  : thinkEffortSelector.currentValue,
              onSelect: (value) => selectConfigOption(thinkEffortSelector.configId, value),
            }
          : null,
        provider: null,
      });

      const handleAgentRoleSelect = useCallback(
        (roleId: AgentRoleId | null) => {
          // None clears only the Role identity. The values it seeded remain the
          // user's draft configuration, matching Chat Landing.
          if (roleId === null) {
            onDraftChange(draft.id, { agentRoleId: undefined });
            return;
          }
          const item = composerAgentRoleItems.find((entry) => entry.role.id === roleId);
          if (!item || item.availability.kind !== 'available') return;
          const agentConfig = agentConfigs.find(
            (config) =>
              config.id === item.role.agentConfigId && config.machineId === parentSession.machineId
          );
          if (!agentConfig) return;
          const patch = buildDraftSessionAgentRolePatch(item.role, agentConfig);
          if (!patch) return;
          setAgentRolePreferenceToken((token) => token + 1);
          onDraftChange(draft.id, patch);
        },
        [agentConfigs, composerAgentRoleItems, draft.id, onDraftChange, parentSession.machineId]
      );
      const activeAgentRole = useMemo(() => {
        if (!agentRolePreference || !draft.agentConfigId) return null;
        return isComposerAgentRoleApplied(agentRolePreference, {
          agentSelection: {
            agentId: draft.agentConfigId,
            machineId: parentSession.machineId,
          },
          modeId: selectedModeId,
          modelId: selectedModelId,
          configOptionValues,
        })
          ? agentRolePreference
          : null;
      }, [
        agentRolePreference,
        configOptionValues,
        draft.agentConfigId,
        parentSession.machineId,
        selectedModeId,
        selectedModelId,
      ]);
      const draftAgentRoleControl = useMemo<SessionAgentRoleControl>(
        () => ({
          items: composerAgentRoleItems,
          selectedRoleId: activeAgentRole?.id ?? null,
          onSelect: handleAgentRoleSelect,
        }),
        [activeAgentRole?.id, composerAgentRoleItems, handleAgentRoleSelect]
      );
      const [pendingAgentRoleSelection, setPendingAgentRoleSelection] =
        useState<AgentRoleId | null>(null);
      const handleAgentRoleSaved = useCallback(
        (role: AgentRole, { created }: { created: boolean }) => {
          if (created) setPendingAgentRoleSelection(role.id);
        },
        []
      );
      useEffect(() => {
        if (!pendingAgentRoleSelection) return;
        const outcome = resolvePendingAgentRoleSelection({
          roleId: pendingAgentRoleSelection,
          items: composerAgentRoleItems,
          isInCatalog: workspaceAgentRoles.some((role) => role.id === pendingAgentRoleSelection),
        });
        if (outcome === 'wait') return;
        setPendingAgentRoleSelection(null);
        if (outcome === 'select') handleAgentRoleSelect(pendingAgentRoleSelection);
      }, [
        composerAgentRoleItems,
        handleAgentRoleSelect,
        pendingAgentRoleSelection,
        workspaceAgentRoles,
      ]);

      const transientSession = useMemo(
        () =>
          ({
            ...parentSession,
            id: draft.sessionId,
            parentSessionId: parentSession.id,
            agentConfigId: draft.agentConfigId,
            agentRoleId: draft.agentRoleId,
            agentRoleRevision: undefined,
            cliType: draft.cliType,
            agentType: draft.agentType,
            contextWindowUsage: undefined,
            status: { type: 'idle' },
          }) satisfies SessionMeta,
        [
          draft.agentConfigId,
          draft.agentRoleId,
          draft.agentType,
          draft.cliType,
          draft.sessionId,
          parentSession,
        ]
      );

      const sessionAgentConfig = useMemo(
        () => agentConfigs.find((config) => config.id === draft.agentConfigId),
        [agentConfigs, draft.agentConfigId]
      );
      const sessionMachineLocalProjects = useMemo(
        () => ({
          ...(sessionMachine?.localProjects ?? {}),
          ...getMachineFlockLocalProjects(machineFlockRows),
        }),
        [machineFlockRows, sessionMachine?.localProjects]
      );
      const resolvedLocalProjectMeta =
        parentSession.project?.kind === 'local'
          ? sessionMachineLocalProjects[parentSession.project.localProjectId]
          : undefined;
      const sessionLocalProjectRootPath = resolvedLocalProjectMeta?.rootPath?.trim() || null;
      const parentProjectRun = parentSession.projectRun;
      const parentProjectMemberRows = useMemo(
        () =>
          buildSessionProjectMemberRows(parentSession, {
            machineId: parentSession.machineId,
            localProjects: sessionMachineLocalProjects,
          }),
        [parentSession, sessionMachineLocalProjects]
      );
      const selectedProjectMemberId = useAtomValue(
        sessionProjectMemberSelectionAtomFamily(parentSession.id)
      );
      const selectedProjectMemberRow = useMemo(
        () =>
          resolveSessionProjectMemberRow(
            parentProjectMemberRows,
            selectedProjectMemberId,
            parentRepoIdentity?.fullName
          ),
        [parentProjectMemberRows, parentRepoIdentity?.fullName, selectedProjectMemberId]
      );
      const activeProjectRepository = parentProjectRun
        ? (selectedProjectMemberRow?.repoFullName ?? null)
        : undefined;
      const activeProjectRemoteRepo = parentProjectRun
        ? (selectedProjectMemberRow?.remoteRepo ?? null)
        : undefined;
      const draftGitHubState = useMemo(
        () =>
          getSessionGitHubState(
            parentSession,
            undefined,
            activeProjectRepository,
            activeProjectRemoteRepo
          ),
        [activeProjectRemoteRepo, activeProjectRepository, parentSession]
      );
      const isLocalSession = Boolean(localMachineId && parentSession.machineId === localMachineId);
      const draftDotlodyPath = resolveMachineDotlodyPath(
        machineFlockRows,
        isLocalSession ? localHomeDir : null
      );
      const draftWorkspacePath = resolveSessionWorkspacePath({
        sessionId: parentSession.id,
        ownerSessionId: parentSession.id,
        isWorktree: parentSession.isWorktree,
        dotlodyPath: draftDotlodyPath,
        project: parentSession.project,
        localProjectRootPath: sessionLocalProjectRootPath,
        repoFullName: draftGitHubState.repoFullName || parentRepoIdentity?.fullName,
        legacyWorkspacePath: sessionMachine?.workspacePaths?.[parentSession.id],
      });
      const draftInfoBarContext = resolveSessionInfoBarContext({
        isProjectRun: Boolean(parentProjectRun),
        selectedProjectMemberRow,
        repoFullName: draftGitHubState.repoFullName || parentRepoIdentity?.fullName,
        isGitLabContext: draftGitHubState.provider === 'gitlab',
        isWorktree: parentSession.isWorktree,
        workspacePath: draftWorkspacePath,
        localProjectName: resolvedLocalProjectMeta?.name,
        branchName: parentSession.branchName?.trim() || null,
        changesDiffStat,
      });
      useLayoutEffect(() => {
        if (
          !parentSessionDocReady ||
          appliedSessionConfigTargetKey !== sessionConfigTargetKey ||
          appliedSessionConfigPreferenceRevision !== sessionConfigPreferenceRevision
        ) {
          return;
        }
        const nextConfigOptionValues =
          Object.keys(configOptionValues).length > 0 ? configOptionValues : undefined;
        if (
          selectedModeId !== draft.modeId ||
          selectedModelId !== draft.modelId ||
          !areConfigOptionValuesEqual(draft.configOptionValues, nextConfigOptionValues)
        ) {
          onDraftChange(draft.id, {
            modeId: selectedModeId,
            modelId: selectedModelId,
            configOptionValues: nextConfigOptionValues,
          });
        }
      }, [
        configOptionValues,
        draft.configOptionValues,
        draft.id,
        draft.modeId,
        draft.modelId,
        onDraftChange,
        parentSessionDocReady,
        selectedModeId,
        selectedModelId,
        appliedSessionConfigTargetKey,
        appliedSessionConfigPreferenceRevision,
        sessionConfigPreferenceRevision,
        sessionConfigTargetKey,
      ]);

      const buildSendPayload = useCallback(
        (
          inputBlocks: SessionInputBlock[],
          preservedInputText?: string,
          effectivePrompt?: string,
          mcpServerIds: readonly McpServerId[] = mcpSelection.selectedIds
        ): DraftSessionSendPayload => {
          const prompt = extractPromptPreviewFromInputBlocks(inputBlocks);
          return {
            draftId: draft.id,
            sessionId: draft.sessionId,
            inputBlocks,
            preservedInputText,
            agentConfigId: draft.agentConfigId,
            ...(activeAgentRole
              ? {
                  agentRoleId: activeAgentRole.id,
                  agentRoleRevision: activeAgentRole.revision,
                }
              : {}),
            cliType: draft.cliType,
            agentType: draft.agentType,
            customAcp: sessionAgentConfig?.customAcp,
            runtimeOverrides: sessionAgentConfig?.runtimeOverrides,
            configOptionSelectors,
            inputConfig: buildSessionTurnInputConfig({
              inputBlocks,
              prompt: effectivePrompt ?? prompt,
              cliType: draft.cliType,
              agentType: draft.agentType,
              modeId: selectedModeId,
              modelId: selectedModelId,
              configOptionValues: dispatchConfigOptionValues,
              issuePRMentions: prompt
                ? extractIssuePRMentionsFromText(
                    prompt,
                    knownIssuePrItems,
                    parentRepoFullName || undefined
                  )
                : undefined,
              mcpServerIds: [...mcpServerIds],
              agentRoleId: activeAgentRole?.id ?? null,
              agentRoleRevision: activeAgentRole?.revision,
              memory: activeAgentRole?.runConfig.memory,
              agentRoleSnapshot: activeAgentRole ? snapshotAgentRole(activeAgentRole) : undefined,
            }),
          };
        },
        [
          activeAgentRole,
          configOptionSelectors,
          draft.agentConfigId,
          draft.agentType,
          draft.cliType,
          sessionAgentConfig?.customAcp,
          sessionAgentConfig?.runtimeOverrides,
          draft.id,
          draft.sessionId,
          dispatchConfigOptionValues,
          knownIssuePrItems,
          mcpSelection.selectedIds,
          parentRepoFullName,
          selectedModeId,
          selectedModelId,
        ]
      );

      const handleSendMessage = useCallback(
        async (
          inputBlocks: SessionInputBlock[],
          _role: unknown,
          options?: SessionSendMessageOptions
        ) => {
          return await onSendDraft({
            ...buildSendPayload(
              inputBlocks,
              undefined,
              options?.effectivePrompt,
              options?.mcpServerIds
            ),
            attachments: options?.attachments,
            onAccepted: () => acceptMcpSend(draft.sessionId, options?.skipMcpOnce),
          });
        },
        [buildSendPayload, draft.sessionId, acceptMcpSend, onSendDraft]
      );

      const handleAgentConfigChange = useCallback(
        (selection: AgentSelection) => {
          const nextConfig = agentConfigs.find((config) => config.id === selection.agentId);
          if (!nextConfig) {
            return;
          }
          const useParentConfig = nextConfig.id === parentSession.agentConfigId;
          const agentDefaults = useParentConfig ? null : readAgentStartDefaults(nextConfig);
          onDraftChange(draft.id, {
            agentConfigId: nextConfig.id,
            cliType: nextConfig.cliType,
            agentType: nextConfig.agentType,
            modeId: agentDefaults?.modeId ?? null,
            modelId: agentDefaults?.modelId ?? null,
            configOptionValues: agentDefaults?.configOptionValues,
          });
        },
        [agentConfigs, draft.id, onDraftChange, parentSession.agentConfigId]
      );

      useImperativeHandle(
        ref,
        () => ({
          focusInput: () => {
            inputAreaRef.current?.focusInput();
          },
          addCommentReference: (reference: CommentReferencePayload) => {
            return inputAreaRef.current?.addCommentReference(reference) ?? false;
          },
          insertSessionMention: (sessionId, options) => {
            return inputAreaRef.current?.insertSessionMention(sessionId, options) ?? false;
          },
        }),
        []
      );

      const draftComposerAgent = useMemo<ComposerAgentState>(
        () => ({
          target: {
            agentConfigId: draft.agentConfigId,
            agentConfig: sessionAgentConfig,
            cliType: draft.cliType,
            agentType: draft.agentType,
          },
          mode: {
            kind: 'unlocked',
            onSelectAgent: handleAgentConfigChange,
          },
        }),
        [
          draft.agentConfigId,
          draft.agentType,
          draft.cliType,
          handleAgentConfigChange,
          sessionAgentConfig,
        ]
      );

      return (
        <div {...stylex.props(draftStyles.root)}>
          <div {...stylex.props(draftStyles.body)}>
            <ChildTabEmptyState onSuggest={(text) => inputAreaRef.current?.setInputText(text)} />
          </div>
          <SessionInfoBar
            status={null}
            projectName={draftInfoBarContext.projectName}
            branch={isMobile ? null : draftInfoBarContext.branch}
            workspaceLocation={draftInfoBarContext.workspaceLocation}
            diffStat={draftInfoBarContext.diffStat}
            onOpenAllChanges={onOpenAllChanges}
            protectFromEdgeBackZone={isMobile}
          />
          <SessionChatInputArea
            ref={inputAreaRef}
            hideTopSpacer
            firstTurnPromptPrefix={activeAgentRole?.promptPrefix}
            session={transientSession}
            botMentionScope="direct"
            sessionLocalProjectRootPath={sessionLocalProjectRootPath}
            isMachineRemoved={!sessionMachine && docMetaCacheReady}
            isAgentBusy={false}
            isDark={isDark}
            isEmptyConversation={true}
            commandsEnabled={commandsEnabled}
            selectedModeId={selectedModeId}
            selectedModelId={selectedModelId}
            modeOptions={modeOptions}
            modelOptions={modelOptions}
            quotaConfig={sessionAgentConfig}
            rateLimits={resolveSessionRateLimits({
              cliType: draft.cliType,
              agentType: draft.agentType,
              agentConfigId: draft.agentConfigId,
              agentConfig: sessionAgentConfig,
              machine: sessionMachine,
            })}
            configOptionSelectors={configOptionSelectors}
            configOptionValues={configOptionValues}
            isRepoPublic={isRepoPublic}
            isRepoLinked={isRepoLinked}
            availableCommands={availableCommands}
            onModeChange={selectMode}
            onModelChange={selectModel}
            onConfigOptionChange={selectConfigOption}
            mcp={mcpSelection.menu}
            mcpSelectionReady={mcpSelection.ready}
            mcpAttention={mcpSelection.attention}
            mcpDefaultsFailed={mcpSelection.defaultsFailed}
            onRetryMcpDefaults={mcpSelection.retryDefaults}
            onSendMessage={handleSendMessage}
            onStop={() => {}}
            onRemoveQueueItem={async () => {}}
            composerAgent={draftComposerAgent}
            agentRoleControl={draftAgentRoleControl}
            onAgentRoleSaved={handleAgentRoleSaved}
            initialInputText={draft.prompt}
            onInputValueChange={(prompt) => onDraftChange(draft.id, { prompt })}
            onCommentReferencesChange={onCommentReferencesChange}
          />
        </div>
      );
    }
  )
);

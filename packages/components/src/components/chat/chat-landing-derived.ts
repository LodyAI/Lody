import { remoteRepoKey, type GitLabRepoRef } from '@lody/shared';
import type { ChatLandingHintType } from './chat-landing-view';
import type { SessionContextType } from './context-switch';
import type { MachineVisibilityAccess } from '@/lib/visible-machine-index';
import {
  getLocalProjectVisibilityKey,
  type LocalProjectVisibilityAccess,
} from '@/lib/visible-local-project-index';

type ChatLandingProjectRefLike =
  | {
      kind: 'github';
      repoFullName?: string | null;
    }
  | {
      kind: 'gitlab';
      remoteRepo?: GitLabRepoRef | null;
    }
  | {
      kind: 'local';
      localProjectId?: string | null;
    }
  | {
      kind?: string | null;
      repoFullName?: string | null;
      localProjectId?: string | null;
      remoteRepo?: GitLabRepoRef | null;
    };

export type ChatLandingProjectSession = {
  machineId: string;
  project?: ChatLandingProjectRefLike | null;
  repoFullName?: string | null;
  /** Set when the session was started from a multi-member project. */
  projectRun?: { id: string } | null;
  lastMessageAt?: number | null;
};

export type ChatLandingProjectRecency = {
  byRepo: ReadonlyMap<string, number>;
  byGitLabRepo: ReadonlyMap<string, number>;
  byProject: ReadonlyMap<string, number>;
  /** Multi-member projects by id, so they rank among recently used projects. */
  byGroup: ReadonlyMap<string, number>;
};

export type SharingReviewActionTarget = 'machines' | 'projects' | null;

/** Composer reminders concern only the resources selected for this conversation. */
export function getChatLandingSharingReviewActionTarget({
  currentUserId,
  machineId,
  localProjectIds,
  machineAccessByMachineId,
  localProjectAccessByKey,
}: {
  currentUserId: string | null;
  machineId: string | null;
  localProjectIds: readonly string[];
  machineAccessByMachineId: ReadonlyMap<string, MachineVisibilityAccess>;
  localProjectAccessByKey: ReadonlyMap<string, LocalProjectVisibilityAccess>;
}): SharingReviewActionTarget {
  if (!currentUserId || !machineId) return null;
  const machine = machineAccessByMachineId.get(machineId);
  if (machine?.ownerUserId !== currentUserId) return null;
  if (!machine.sharedWithTeam) return 'machines';
  return localProjectIds.some((id) => {
    const project = localProjectAccessByKey.get(getLocalProjectVisibilityKey(machineId, id));
    return project?.ownerUserId === currentUserId && !project.sharedWithTeam;
  })
    ? 'projects'
    : null;
}

export function getSharingReviewActionTarget({
  privateMachineCount,
  privateProjectCount,
}: {
  privateMachineCount: number;
  privateProjectCount: number;
}): SharingReviewActionTarget {
  if (privateMachineCount > 0) return 'machines';
  if (privateProjectCount > 0) return 'projects';
  return null;
}

export function shouldRetrySharingReviewConflict({
  writerId,
  attempt,
  serverWriterId,
  serverAttempt,
  isLatestAttempt,
}: {
  writerId: string;
  attempt: number;
  serverWriterId: string | null;
  serverAttempt: number | null;
  isLatestAttempt: boolean;
}): boolean {
  return (
    isLatestAttempt &&
    serverWriterId === writerId &&
    serverAttempt !== null &&
    serverAttempt < attempt
  );
}

export function getSharingReviewSourcesReady({
  docMetaCacheReady,
  visibleMachinesLoading,
  visibleLocalProjectsLoading,
  repositoriesReady,
  isMetaRoomFirstSyncPending,
}: {
  docMetaCacheReady: boolean;
  visibleMachinesLoading: boolean;
  visibleLocalProjectsLoading: boolean;
  repositoriesReady: boolean;
  isMetaRoomFirstSyncPending: boolean;
}): boolean {
  return (
    docMetaCacheReady &&
    !visibleMachinesLoading &&
    !visibleLocalProjectsLoading &&
    repositoriesReady &&
    !isMetaRoomFirstSyncPending
  );
}

export function getSharingReviewSourceRevision(parts: readonly string[]): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const part of parts) {
    const framed = `${part.length}:${part};`;
    for (let index = 0; index < framed.length; index += 1) {
      const code = framed.charCodeAt(index);
      first = Math.imul(first ^ code, 0x01000193);
      second = Math.imul(second ^ code, 0x85ebca6b);
    }
  }
  first = Math.imul(first ^ (first >>> 16), 0x85ebca6b);
  second = Math.imul(second ^ (second >>> 13), 0xc2b2ae35);
  return `v1-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

export function getSharingReviewTeamLooksEmpty({
  sourcesReady,
  machineCount,
  localProjectCount,
  activeSessionCount,
  archivedSessionCount,
  githubRepositoryCount,
}: {
  sourcesReady: boolean;
  machineCount: number;
  localProjectCount: number;
  activeSessionCount: number;
  archivedSessionCount: number;
  githubRepositoryCount: number;
}): boolean {
  return (
    sourcesReady &&
    machineCount === 0 &&
    localProjectCount === 0 &&
    activeSessionCount === 0 &&
    archivedSessionCount === 0 &&
    githubRepositoryCount === 0
  );
}

export function getSharingReviewTeamHasNoVisibleLocalResources({
  sourcesReady,
  machineCount,
  localProjectCount,
}: {
  sourcesReady: boolean;
  machineCount: number;
  localProjectCount: number;
}): boolean {
  return sourcesReady && machineCount === 0 && localProjectCount === 0;
}

type ChatLandingRepositorySortItem = {
  fullName: string;
};

type ChatLandingLocalProjectSortItem = {
  key: string;
  project: {
    name: string;
    lastOpenedAtMs?: number | null;
    createdAtMs?: number | null;
  };
};

type ChatLandingMachineOnlineMeta = {
  id: string;
};

export interface ChatLandingMachineReachableArgs {
  machineId: string;
  localMachineId?: string | null;
  machines: ReadonlyMap<string, ChatLandingMachineOnlineMeta>;
  /** Presence-based machine liveness (see useMachineOnlineStatus). */
  isMachineOnline: (machineId: string) => boolean;
}

export interface ChatLandingHasOnlineMachineArgs {
  localMachineId?: string | null;
  machines: ReadonlyMap<string, ChatLandingMachineOnlineMeta>;
  isMachineOnline: (machineId: string) => boolean;
}

export interface ChatLandingBranchSelectorStateArgs {
  contextType: SessionContextType;
  workdirMode?: 'local' | 'worktree';
  selectedRepo?: string;
  repoBranchesCount: number;
  hasRepoDefaultBranch: boolean;
  hasSelectedLocalProject: boolean;
  selectedLocalProjectId?: string | null;
  isRuntimeInitializing: boolean;
  isLoadingLocalGitState: boolean;
  hasLocalGit: boolean;
  branchOptionsCount: number;
}

export interface ChatLandingSubmitDisabledArgs {
  submitting: boolean;
  hasBlockingImages: boolean;
  hasBlockingFiles: boolean;
  hasSendableContent: boolean;
  contextType: SessionContextType;
  workdirMode?: 'local' | 'worktree';
  hasSelectedLocalProject: boolean;
  isRuntimeInitializing: boolean;
  isLoadingLocalGitState: boolean;
  hasLocalGitStateError: boolean;
  /** The MCP selection still waits on project defaults that have not been read. */
  mcpDefaultsPending?: boolean;
}

export type ChatLandingComposerStatus<TMessage = unknown> = {
  message: TMessage;
  tone: 'error' | 'warning' | 'info';
};

export interface ChatLandingVisibleComposerStatusArgs<TMessage = unknown> {
  contextType: SessionContextType;
  composerStatus: ChatLandingComposerStatus<TMessage> | null;
  localGitStateError: string | null;
  selectedMachineProjectStatus?: ChatLandingComposerStatus<TMessage> | null;
}

export interface ChatLandingInitialDataLoadingArgs {
  isRuntimeInitializing: boolean;
  isVisibleMachinesLoading: boolean;
  isDocMetaCacheReady: boolean;
  localMachineStateAttempted: boolean;
  hasSelectableMachine: boolean;
}

type ChatLandingLocalProjectMeta = {
  ownerUserId?: string | null;
  localProjects?: Record<string, unknown> | null;
};

export interface ChatLandingLocalProjectAvailabilityArgs {
  currentUserId?: string | null;
  selectedLocalProjectId?: string | null;
  machine?: ChatLandingLocalProjectMeta | null;
  machineOwnerUserId?: string | null;
  isMachineSharedWithTeam?: boolean;
  isProjectShared?: boolean;
  isVisibleMachinesLoading: boolean;
  // Missing local-project rows are authoritative only after the selected
  // machine's Flock doc completes a remote catch-up.
  isMachineFlockRemoteSynced: boolean;
  // Without this, a non-owner restoring a saved shared project gets toasted
  // as unavailable in the brief window before the share-rows query resolves.
  isVisibleLocalProjectsLoading?: boolean;
  isDocMetaCacheReady: boolean;
  // True until the durable meta-room remote first-sync completes. Machine
  // identity arrives through that room; machine-owned local-project rows arrive
  // separately through Machine Flock.
  isMetaRoomFirstSyncPending?: boolean;
}

export interface ChatLandingSelectedMachineProjectStatusArgs {
  contextType: SessionContextType;
  selectedMachineId?: string | null;
  hasSelectedLocalProject: boolean;
  hasAnyVisibleLocalProject: boolean;
  selectedMachineHasVisibleLocalProject: boolean;
  isVisibleLocalProjectsLoading: boolean;
  isDocMetaCacheReady: boolean;
}

export type ChatLandingSelectedMachineProjectStatus =
  | 'no-projects-on-selected-machine'
  | 'no-local-projects'
  | null;

function getFiniteTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function getSessionGitHubRepoFullName(session: ChatLandingProjectSession): string | null {
  if (session.project?.kind === 'github') {
    return session.project.repoFullName?.trim() || null;
  }
  return session.repoFullName?.trim() || null;
}

function getSessionLocalProjectKey(session: ChatLandingProjectSession): string | null {
  if (session.project?.kind !== 'local') {
    return null;
  }
  const localProjectId = session.project.localProjectId?.trim();
  if (!session.machineId || !localProjectId) {
    return null;
  }
  return `${session.machineId}:${localProjectId}`;
}

function recordLatestTimestamp(map: Map<string, number>, key: string | null, value: unknown): void {
  if (!key) return;
  const timestamp = getFiniteTimestamp(value);
  if (timestamp === null) return;
  const previous = map.get(key);
  if (previous === undefined || timestamp > previous) {
    map.set(key, timestamp);
  }
}

function compareNullableTimestampDesc(left: number | undefined, right: number | undefined): number {
  const leftTimestamp = getFiniteTimestamp(left);
  const rightTimestamp = getFiniteTimestamp(right);
  if (leftTimestamp !== null && rightTimestamp !== null && leftTimestamp !== rightTimestamp) {
    return rightTimestamp - leftTimestamp;
  }
  if (leftTimestamp !== null && rightTimestamp === null) return -1;
  if (leftTimestamp === null && rightTimestamp !== null) return 1;
  return 0;
}

function getSessionGitLabRepoKey(session: ChatLandingProjectSession): string | null {
  if (session.project?.kind !== 'gitlab' || !session.project.remoteRepo) {
    return null;
  }
  return remoteRepoKey(session.project.remoteRepo);
}

export function getChatLandingProjectRecency(
  sessions: Iterable<ChatLandingProjectSession>
): ChatLandingProjectRecency {
  const byRepo = new Map<string, number>();
  const byGitLabRepo = new Map<string, number>();
  const byProject = new Map<string, number>();
  const byGroup = new Map<string, number>();
  for (const session of sessions) {
    const repoFullName = getSessionGitHubRepoFullName(session);
    recordLatestTimestamp(byRepo, repoFullName, session.lastMessageAt);
    recordLatestTimestamp(byRepo, repoFullName?.toLowerCase() ?? null, session.lastMessageAt);
    recordLatestTimestamp(byGitLabRepo, getSessionGitLabRepoKey(session), session.lastMessageAt);
    recordLatestTimestamp(byProject, getSessionLocalProjectKey(session), session.lastMessageAt);
    recordLatestTimestamp(byGroup, session.projectRun?.id ?? null, session.lastMessageAt);
  }
  return { byRepo, byGitLabRepo, byProject, byGroup };
}

export function compareChatLandingRepositoryByRecency(
  left: ChatLandingRepositorySortItem,
  right: ChatLandingRepositorySortItem,
  latestMessageAtByRepo: ReadonlyMap<string, number>
): number {
  const timestampComparison = compareNullableTimestampDesc(
    latestMessageAtByRepo.get(left.fullName) ??
      latestMessageAtByRepo.get(left.fullName.toLowerCase()),
    latestMessageAtByRepo.get(right.fullName) ??
      latestMessageAtByRepo.get(right.fullName.toLowerCase())
  );
  if (timestampComparison !== 0) return timestampComparison;
  return left.fullName.localeCompare(right.fullName);
}

export function compareChatLandingLocalProjectByRecency(
  left: ChatLandingLocalProjectSortItem,
  right: ChatLandingLocalProjectSortItem,
  latestMessageAtByProject: ReadonlyMap<string, number>
): number {
  const timestampComparison = compareNullableTimestampDesc(
    latestMessageAtByProject.get(left.key),
    latestMessageAtByProject.get(right.key)
  );
  if (timestampComparison !== 0) return timestampComparison;
  const projectTimestampComparison = compareNullableTimestampDesc(
    left.project.lastOpenedAtMs ?? left.project.createdAtMs ?? undefined,
    right.project.lastOpenedAtMs ?? right.project.createdAtMs ?? undefined
  );
  if (projectTimestampComparison !== 0) return projectTimestampComparison;
  const nameComparison = left.project.name.localeCompare(right.project.name);
  if (nameComparison !== 0) return nameComparison;
  return left.key.localeCompare(right.key);
}

// Single source of truth for the two empty-local-project i18n keys so the
// selector empty-text and the composer warning can't drift apart. Each caller
// still decides its own scope; only the key pairing is shared.
export function getEmptyLocalProjectsMessageKey(scopedToSelectedMachine: boolean): string {
  return scopedToSelectedMachine
    ? 'chat.mobileHome.emptyLocalProjects'
    : 'chat.mobileHome.emptyLocalProjectsAllMachines';
}

export function getChatLandingHintType({
  hasNoMachine,
  hasNoAgentConfig,
  isInitialDataLoading,
}: {
  hasNoMachine: boolean;
  hasNoAgentConfig: boolean;
  isInitialDataLoading: boolean;
}): ChatLandingHintType {
  // Suppress the empty-state banners while the first load is still in flight.
  // Otherwise the UI would falsely tell the user they have no machine / no
  // agent during the brief window before machine metadata and agent configs
  // arrive on app launch.
  if (isInitialDataLoading) {
    return null;
  }
  if (hasNoMachine) {
    return 'no-machine';
  }
  if (hasNoAgentConfig) {
    return 'no-agent-config';
  }
  return null;
}

export function getChatLandingInitialDataLoading({
  isRuntimeInitializing,
  isVisibleMachinesLoading,
  isDocMetaCacheReady,
  localMachineStateAttempted,
  hasSelectableMachine,
}: ChatLandingInitialDataLoadingArgs): boolean {
  if (isRuntimeInitializing || !isDocMetaCacheReady || !localMachineStateAttempted) {
    return true;
  }

  return isVisibleMachinesLoading && !hasSelectableMachine;
}

export function getChatLandingLocalProjectAvailability({
  currentUserId,
  selectedLocalProjectId,
  machine,
  machineOwnerUserId,
  isMachineSharedWithTeam = false,
  isProjectShared = false,
  isVisibleMachinesLoading,
  isMachineFlockRemoteSynced,
  isVisibleLocalProjectsLoading = false,
  isDocMetaCacheReady,
  isMetaRoomFirstSyncPending = false,
}: ChatLandingLocalProjectAvailabilityArgs): 'pending' | 'available' | 'unavailable' {
  if (!currentUserId || !selectedLocalProjectId) {
    return 'pending';
  }

  if (isVisibleMachinesLoading || isVisibleLocalProjectsLoading || !isDocMetaCacheReady) {
    return 'pending';
  }

  const effectiveMachineOwnerUserId = machineOwnerUserId ?? machine?.ownerUserId ?? null;
  if (!machine || !effectiveMachineOwnerUserId) {
    // The machine doc lands with the meta-room first sync, so an absent machine
    // means "not synced yet" — not "gone" — until that sync completes.
    return isMetaRoomFirstSyncPending ? 'pending' : 'unavailable';
  }

  // Mirrors the dual gate in `machines.canUseMachineFromCliToken`: dispatch
  // would deny non-owners unless both machine and project are explicitly
  // shared, so the dropdown must not pretend the project is reachable.
  if (
    effectiveMachineOwnerUserId !== currentUserId &&
    (!isMachineSharedWithTeam || !isProjectShared)
  ) {
    return 'unavailable';
  }

  if (Object.prototype.hasOwnProperty.call(machine.localProjects ?? {}, selectedLocalProjectId)) {
    return 'available';
  }

  return isMachineFlockRemoteSynced ? 'unavailable' : 'pending';
}

export function shouldReportLocalProjectUnavailable({
  availability,
  removalInProgress,
}: {
  availability: 'pending' | 'available' | 'unavailable';
  removalInProgress: boolean;
}): boolean {
  return availability === 'unavailable' && !removalInProgress;
}

export function getChatLandingSelectedMachineProjectStatus({
  contextType,
  selectedMachineId,
  hasSelectedLocalProject,
  hasAnyVisibleLocalProject,
  selectedMachineHasVisibleLocalProject,
  isVisibleLocalProjectsLoading,
  isDocMetaCacheReady,
}: ChatLandingSelectedMachineProjectStatusArgs): ChatLandingSelectedMachineProjectStatus {
  if (contextType !== 'local' || !selectedMachineId || hasSelectedLocalProject) {
    return null;
  }

  if (isVisibleLocalProjectsLoading || !isDocMetaCacheReady) {
    return null;
  }

  if (selectedMachineHasVisibleLocalProject) {
    return null;
  }

  return hasAnyVisibleLocalProject ? 'no-projects-on-selected-machine' : 'no-local-projects';
}

export function isChatLandingMachineReachable({
  machineId,
  localMachineId,
  machines,
  isMachineOnline,
}: ChatLandingMachineReachableArgs): boolean {
  if (machineId === localMachineId) return true;
  return machines.has(machineId) && isMachineOnline(machineId);
}

export type ChatLandingSelectedMachineState = 'none' | 'available' | 'unknown' | 'offline';

/**
 * Only 'offline' may stop a send. 'unknown' means presence cannot answer, so the
 * chat proceeds and fails against the machine's own deadline if it really is down.
 */
export function getChatLandingSelectedMachineState({
  machineId,
  localMachineId,
  machines,
  isMachineOnline,
  onlineStatus,
}: Omit<ChatLandingMachineReachableArgs, 'machineId'> & {
  machineId: string | null;
  onlineStatus: 'online' | 'offline' | 'unknown';
}): ChatLandingSelectedMachineState {
  if (!machineId) return 'none';
  if (isChatLandingMachineReachable({ machineId, localMachineId, machines, isMachineOnline })) {
    return 'available';
  }
  if (!machines.has(machineId)) return 'none';
  return onlineStatus === 'offline' ? 'offline' : 'unknown';
}

export function getChatLandingHasAnyOnlineMachine({
  localMachineId,
  machines,
  isMachineOnline,
}: ChatLandingHasOnlineMachineArgs): boolean {
  if (localMachineId) return true;

  for (const machine of machines.values()) {
    if (
      isChatLandingMachineReachable({
        machineId: machine.id,
        localMachineId,
        machines,
        isMachineOnline,
      })
    ) {
      return true;
    }
  }

  return false;
}

export function getChatLandingBranchSelectorState({
  contextType,
  workdirMode = 'local',
  selectedRepo,
  repoBranchesCount,
  hasRepoDefaultBranch,
  hasSelectedLocalProject,
  selectedLocalProjectId,
  isRuntimeInitializing,
  isLoadingLocalGitState,
  hasLocalGit,
  branchOptionsCount,
}: ChatLandingBranchSelectorStateArgs) {
  const showBranchSelector =
    contextType === 'github' ||
    (contextType === 'local' &&
      workdirMode === 'worktree' &&
      hasSelectedLocalProject &&
      hasLocalGit);

  const isBranchDisabled =
    contextType === 'github'
      ? !selectedRepo || (repoBranchesCount === 0 && !hasRepoDefaultBranch)
      : isRuntimeInitializing || isLoadingLocalGitState || branchOptionsCount === 0;

  const branchSelectorKey =
    contextType === 'github'
      ? `github:${selectedRepo ?? 'none'}`
      : `local:${selectedLocalProjectId ?? 'none'}`;

  return {
    showBranchSelector,
    isBranchDisabled,
    branchSelectorKey,
  };
}

export function getChatLandingSubmitDisabled({
  submitting,
  hasBlockingImages,
  hasBlockingFiles,
  hasSendableContent,
  contextType,
  workdirMode = 'local',
  hasSelectedLocalProject,
  isRuntimeInitializing,
  isLoadingLocalGitState,
  hasLocalGitStateError,
  mcpDefaultsPending = false,
}: ChatLandingSubmitDisabledArgs): boolean {
  if (
    submitting ||
    hasBlockingImages ||
    hasBlockingFiles ||
    !hasSendableContent ||
    mcpDefaultsPending
  ) {
    return true;
  }

  return (
    contextType === 'local' &&
    hasSelectedLocalProject &&
    (isRuntimeInitializing ||
      (workdirMode === 'worktree' && (isLoadingLocalGitState || hasLocalGitStateError)))
  );
}

export function getChatLandingVisibleComposerStatus<TMessage>({
  contextType,
  composerStatus,
  selectedMachineProjectStatus,
}: ChatLandingVisibleComposerStatusArgs<TMessage>): ChatLandingComposerStatus<
  TMessage | string
> | null {
  if (composerStatus) {
    return composerStatus;
  }
  if (contextType !== 'local') {
    return null;
  }
  // Raw local Git / RPC transport failures have a scoped retry control and
  // must not take over the landing composer as status copy.
  return selectedMachineProjectStatus ?? null;
}

export type ChatLandingContext = 'local' | 'github' | 'gitlab' | 'chat' | 'group';

/** URL selection fields shared by `/chat`, mobile base context, and `ChatLanding` pre-selection. */
export type ChatLandingSelectionParams = {
  context?: ChatLandingContext;
  machine?: string;
  project?: string;
  repo?: string;
  /** GitLab host base URL; only meaningful with `context: 'gitlab'`. */
  baseUrl?: string;
  /** Project group id; only meaningful with `context: 'group'`. */
  group?: string;
};

export function pickChatLandingSelectionParams(
  source: ChatLandingSelectionParams | null | undefined
): ChatLandingSelectionParams {
  if (!source) return {};
  return {
    ...(source.context !== undefined ? { context: source.context } : {}),
    ...(source.machine !== undefined ? { machine: source.machine } : {}),
    ...(source.project !== undefined ? { project: source.project } : {}),
    ...(source.repo !== undefined ? { repo: source.repo } : {}),
    ...(source.baseUrl !== undefined ? { baseUrl: source.baseUrl } : {}),
    ...(source.group !== undefined ? { group: source.group } : {}),
  };
}

export function hasChatLandingSelectionParams(
  params: ChatLandingSelectionParams | null | undefined
): boolean {
  if (!params) return false;
  return (
    params.context !== undefined ||
    params.machine !== undefined ||
    params.project !== undefined ||
    params.repo !== undefined ||
    params.baseUrl !== undefined ||
    params.group !== undefined
  );
}

/** Identity of one URL-named selection (pre-selection intent or mirrored state). */
export function buildChatLandingPreSelectionKey({
  context,
  machine,
  project,
  repo,
  baseUrl,
  group,
}: ChatLandingSelectionParams): string {
  // Optional suffixes are appended only when present, so existing keys keep their shape.
  const base = `${context}|${machine}|${project}|${repo}`;
  const withBaseUrl = baseUrl ? `${base}|${baseUrl}` : base;
  return group ? `${withBaseUrl}|${group}` : withBaseUrl;
}

/** Search-parameter contract of the `/$workspaceName/chat` route. */
export type ChatLandingSearch = ChatLandingSelectionParams & {
  /** Installation advice survives the desktop settings route-to-modal handoff. */
  github_install_error?: string;
  pinSection?: string;
};

export function parseChatLandingSearch(search: Record<string, unknown>): ChatLandingSearch {
  return {
    github_install_error:
      typeof search.github_install_error === 'string' ? search.github_install_error : undefined,
    context:
      search.context === 'local' ||
      search.context === 'github' ||
      search.context === 'gitlab' ||
      search.context === 'chat' ||
      search.context === 'group'
        ? search.context
        : undefined,
    machine: typeof search.machine === 'string' ? search.machine : undefined,
    project: typeof search.project === 'string' ? search.project : undefined,
    repo: typeof search.repo === 'string' ? search.repo : undefined,
    baseUrl: typeof search.baseUrl === 'string' ? search.baseUrl : undefined,
    group: typeof search.group === 'string' ? search.group : undefined,
    pinSection:
      typeof search.pinSection === 'string' && search.pinSection ? search.pinSection : undefined,
  };
}

/**
 * `machineId:localProjectId` named by the current URL, or null. Shared by the
 * sidebar's row highlight and by the selection-URL mirror's participation
 * checks over the same URL contract.
 */
export function getSelectedLocalProjectKey(
  pathname: string,
  workspaceSlug: string | null,
  search?: Record<string, unknown>
): string | null {
  const workspacePrefix = workspaceSlug ? `/${workspaceSlug}` : '';
  const normalizedPath =
    workspaceSlug && pathname.startsWith(workspacePrefix)
      ? pathname.slice(workspacePrefix.length) || '/'
      : pathname;

  const segments = normalizedPath.split('/').filter(Boolean);

  // New route: /chat?context=local&machine=X&project=Y
  if (
    segments[0] === 'chat' &&
    search?.context === 'local' &&
    typeof search?.machine === 'string' &&
    typeof search?.project === 'string'
  ) {
    return `${search.machine}:${search.project}`;
  }

  // Legacy route: /local/$machineId/$localProjectId
  if (segments[0] !== 'local') return null;
  const machineId = segments[1];
  const localProjectId = segments[2];
  if (!machineId || !localProjectId) return null;
  return `${machineId}:${localProjectId}`;
}

export type ChatLandingEffectiveSelection =
  | { kind: 'incomplete' }
  | { kind: 'chat' }
  | { kind: 'group'; projectId: string }
  | { kind: 'local'; machineId: string; localProjectId: string }
  | { kind: 'github'; repoFullName: string }
  | { kind: 'gitlab'; machineId: string; remoteRepo: GitLabRepoRef };

/**
 * The chat-route search params that truthfully name the composer's current
 * selection. An incomplete selection maps to an empty search: the URL then
 * names nothing rather than something stale.
 */
export function getChatLandingSelectionSearch(
  selection: ChatLandingEffectiveSelection
): ChatLandingSearch {
  switch (selection.kind) {
    case 'chat':
      return { context: 'chat' };
    case 'group':
      return { context: 'group', group: selection.projectId };
    case 'local':
      return { context: 'local', machine: selection.machineId, project: selection.localProjectId };
    case 'github':
      return { context: 'github', repo: selection.repoFullName };
    case 'gitlab':
      return {
        context: 'gitlab',
        machine: selection.machineId,
        repo: selection.remoteRepo.repoPath,
        baseUrl: selection.remoteRepo.baseUrl,
      };
    case 'incomplete':
      return {};
    default: {
      const _exhaustive: never = selection;
      return _exhaustive;
    }
  }
}

export type ChatLandingSelectionSyncDecision = 'skip' | 'arm' | 'sync';

/**
 * Whether the landing should mirror its effective selection back into the URL.
 *
 * Once the URL names a selection it must keep telling the truth: steering or
 * clearing the composer selection would otherwise leave a stale project in the
 * URL, making that project's sidebar row an identical-URL no-op. A URL that
 * names nothing stays untouched, so restored defaults and auto-selection never
 * rewrite a plain landing address.
 *
 * `arm` covers the commit in which a URL intent was just applied: the observed
 * selection still predates the application, so mirroring would race the intent
 * and write the stale selection back over it. The caller arms the mirror and
 * compares again once the applied selection has rendered.
 */
export function getChatLandingSelectionSyncDecision({
  urlNamesSelection,
  intentApplied,
  armed,
  urlKey,
  selectionKey,
}: {
  urlNamesSelection: boolean;
  intentApplied: boolean;
  armed: boolean;
  urlKey: string;
  selectionKey: string;
}): ChatLandingSelectionSyncDecision {
  if (!urlNamesSelection || !intentApplied) return 'skip';
  if (!armed) return 'arm';
  return selectionKey === urlKey ? 'skip' : 'sync';
}

export function compareUnifiedProjectOptions(
  left: { label: string; value: string; lastUsedAt?: number },
  right: { label: string; value: string; lastUsedAt?: number }
): number {
  if (left.lastUsedAt !== undefined && right.lastUsedAt !== undefined) {
    if (left.lastUsedAt !== right.lastUsedAt) return right.lastUsedAt - left.lastUsedAt;
  } else if (left.lastUsedAt !== undefined) {
    return -1;
  } else if (right.lastUsedAt !== undefined) {
    return 1;
  }
  const labelComparison = left.label.localeCompare(right.label);
  return labelComparison !== 0 ? labelComparison : left.value.localeCompare(right.value);
}

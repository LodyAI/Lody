import {
  getMachineFlockLocalProjects,
  getSessionRoomId,
  resolveProjectRepoLabel,
  type ElectronCliState,
  type LocalProjectId,
  type LocalProjectMeta,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { useParams } from '@tanstack/react-router';
import { lazy, Suspense, useMemo } from 'react';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { sessionLiveStatusAtomFamily } from '@/atoms/presence';
import { useElectronCliDaemon } from '@/hooks/use-electron-cli-daemon';
import { useMachineFlockRows } from '@/hooks/use-machine-flock-rows';
import { createElectronTerminalChannel } from './terminal/electron-terminal-channel';
import { isOpaqueTerminalTitle } from './terminal/terminal-tab-title';

const LOCAL_PROJECT_FLOCK_OPTIONS = {
  families: ['localProject'] as const,
};

function readLocalProjectLabel(project: LocalProjectMeta | undefined): string {
  const name = project?.name?.trim();
  if (name) return name;
  return project?.rootPath?.trim().split(/[\\/]/).filter(Boolean).at(-1) ?? '';
}

export function buildSessionTerminalDefaultTitle(
  session: SessionMeta | null | undefined,
  localProjects?: Record<LocalProjectId, LocalProjectMeta>
): string | undefined {
  if (!session) return undefined;
  const repoFullName = resolveProjectRepoLabel(session.project, session.repoFullName) ?? '';
  const repoShortName = repoFullName ? repoFullName.split('/').pop()?.trim() || repoFullName : '';
  const localProjectName =
    session.project?.kind === 'local'
      ? readLocalProjectLabel(localProjects?.[session.project.localProjectId])
      : '';
  const candidates = [localProjectName, repoShortName, session.title?.trim() ?? ''];
  const projectLabel =
    candidates.find((value) => value && !isOpaqueTerminalTitle(value, session.id)) ?? '';
  const rawBranch = session.branchName?.trim() ?? '';
  const branch = rawBranch && !isOpaqueTerminalTitle(rawBranch, session.id) ? rawBranch : '';
  if (projectLabel && branch) return `${projectLabel} · ${branch}`;
  return projectLabel || branch || undefined;
}

/* Keep xterm out of the boot chunk and browser-only workspaces. */
const TerminalDock = lazy(() =>
  import('./terminal/terminal-dock').then((module) => ({ default: module.TerminalDock }))
);

function canUseTerminalCliState(state: ElectronCliState | null, workspaceId?: string): boolean {
  if (!state) return false;
  if (state.phase === 'running' || state.phase === 'degraded') return true;
  // Fleet connectivity also includes unrelated workspace retries. A ready local
  // runtime can serve terminals while that aggregate status is reconnecting.
  const runtime = state.runtime;
  return (
    state.phase === 'reconnecting' &&
    state.desiredState === 'running' &&
    state.localAgentEnabled &&
    runtime?.startupStage === 'ready' &&
    (runtime.phase === 'running' || runtime.phase === 'degraded') &&
    runtime.connectedWorkspaces?.some((workspace) => workspace.id === workspaceId) === true
  );
}

/**
 * Isolated leaf that opens the Machine Flock `localProject` subscription only
 * for active local-project sessions, keeping `<TerminalDock>` out of
 * workspace-wide Flock re-render loops.
 */
function LocalProjectFlockSubscription({ machineId }: { machineId: MachineId }) {
  useMachineFlockRows(machineId, LOCAL_PROJECT_FLOCK_OPTIONS);
  return null;
}

function ElectronTerminalDockHost() {
  const params = useParams({ strict: false });
  const localMachineId = useAtomValue(localMachineIdAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const routeSessionId =
    typeof params.sessionId === 'string' && params.sessionId.trim()
      ? (params.sessionId as SessionId)
      : null;
  const routeSessionRoomId = getSessionRoomId((routeSessionId ?? '__no_session__') as SessionId);
  const routeSession = useAtomValue(sessionMetaAtomFamily(routeSessionRoomId));
  const routeSessionLiveStatus = useAtomValue(
    sessionLiveStatusAtomFamily((routeSessionId ?? '__no_session__') as SessionId)
  );
  const { state: cliState } = useElectronCliDaemon();

  const terminalChannel = useMemo(() => createElectronTerminalChannel(), []);

  const isRouteSessionLocal =
    Boolean(terminalChannel && routeSessionId && localMachineId) &&
    routeSession?.machineId === localMachineId;
  const localProjectId =
    isRouteSessionLocal && routeSession?.project?.kind === 'local'
      ? routeSession.project.localProjectId
      : undefined;
  const localProjectMachineId = localProjectId ? routeSession?.machineId : undefined;
  const routeMachine = useAtomValue(getMachineMetaByIdAtomFamily(localProjectMachineId));
  const workspaceId = runtime?.workspaceId;

  // Project only the active local project's Flock metadata so unrelated Flock
  // mutations across the workspace do not re-render TerminalDock.
  const flockLocalProjectAtom = useMemo(
    () =>
      selectAtom(
        machineFlockRowsByWorkspaceAtom,
        (rowsByWorkspace) => {
          if (!workspaceId || !localProjectMachineId || !localProjectId) return undefined;
          const rows = rowsByWorkspace[String(workspaceId)]?.[String(localProjectMachineId)];
          return rows ? getMachineFlockLocalProjects(rows)[localProjectId] : undefined;
        },
        (a, b) => a?.name === b?.name && a?.rootPath === b?.rootPath
      ),
    [localProjectId, localProjectMachineId, workspaceId]
  );
  const flockLocalProject = useAtomValue(flockLocalProjectAtom);

  const isRouteSessionReadyForTerminal =
    Boolean(routeSession?.acpSessionId) || routeSessionLiveStatus != null;
  const canCreateTerminal =
    isRouteSessionLocal &&
    canUseTerminalCliState(cliState, workspaceId) &&
    isRouteSessionReadyForTerminal;
  const terminalSessionId =
    terminalChannel && isRouteSessionLocal && routeSessionId ? routeSessionId : undefined;

  const resolvedLocalProject =
    flockLocalProject ??
    (localProjectId ? routeMachine?.localProjects?.[localProjectId] : undefined);
  const defaultTerminalTitle = buildSessionTerminalDefaultTitle(
    routeSession,
    localProjectId && resolvedLocalProject ? { [localProjectId]: resolvedLocalProject } : undefined
  );

  if (!terminalChannel) return null;

  return (
    <>
      {localProjectMachineId ? (
        <LocalProjectFlockSubscription machineId={localProjectMachineId} />
      ) : null}
      <Suspense fallback={null}>
        <TerminalDock
          channel={terminalChannel}
          sessionId={terminalSessionId}
          defaultTitle={defaultTerminalTitle}
          canCreateTerminal={canCreateTerminal}
        />
      </Suspense>
    </>
  );
}

/**
 * Mounts the bottom terminal dock for the active route session. Electron-only,
 * and only wires a real `sessionId` when the route session is a local project on
 * this machine — that gate is also what makes the session header's dock icon and
 * the ⌃`/⌘J command appear (via the dock controller). The daemon status +
 * restart/terminate controls now live in Settings → General → Startup.
 */
export function TerminalDockHost() {
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  if (!isElectron) return null;
  return <ElectronTerminalDockHost />;
}

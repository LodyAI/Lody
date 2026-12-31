import type { ElectronCliState } from '@lody/shared';

/** Whether the local CLI currently runs this workspace, from its reported runtime state;
 * `null` until the first snapshot. Only an activated identity starts an encrypted
 * workspace, so a listed workspace already has a working local agent. */
export function localAgentRunsWorkspace(
  state: ElectronCliState | null,
  workspaceId: string
): boolean | null {
  if (!state) return null;
  // A stopped, failed or (re)starting process may still carry its last runtime snapshot.
  if (!['running', 'degraded', 'reconnecting', 'offline'].includes(state.phase)) return false;
  return state.runtime?.connectedWorkspaces?.some((item) => item.id === workspaceId) === true;
}

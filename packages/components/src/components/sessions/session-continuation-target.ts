import type { MachineId } from '@lody/shared';
import { workspaceSupports } from '@lody/shared/workspace-streams-content';
import type { WorkspaceRuntime } from '@/atoms/runtime';

export type SessionContinuationTarget = {
  workspaceId: string;
  machineId: string;
  sessionId: string;
  remote?: { runtime: WorkspaceRuntime; requesterUserId: string };
};

export type SessionContinuationTargetInput = {
  runtime: WorkspaceRuntime | null | undefined;
  workspaceId: string | null | undefined;
  machineId: string | null | undefined;
  sessionId: string | null | undefined;
  /** The desktop CLI's live machine identity; `null` on Web and while it is unreachable. */
  localMachineId: MachineId | null;
  /** The desktop CLI's last reported machine identity, retained across an outage. */
  lastKnownLocalMachineId: MachineId | null;
  requesterUserId: string | null | undefined;
  hasAutomationProofIssuer: boolean;
};

/**
 * Picks the automation owner a Session page talks to: the desktop CLI over local
 * IPC for its own machine, otherwise the machine over workspace Machine RPC with
 * a cloud-minted proof. Web has no local machine, so every Web Session takes the
 * remote path. A Session on the desktop's own machine never falls through to
 * remote control while its CLI is unreachable — that machine has no remote owner.
 */
export function sessionContinuationTarget(
  input: SessionContinuationTargetInput
): SessionContinuationTarget | null {
  const { runtime, workspaceId, machineId, sessionId } = input;
  if (!runtime || !workspaceId || !machineId || !sessionId) return null;
  const content = { mode: runtime.contentMode === 'e2ee' ? 'protected' : 'plaintext' } as const;
  if (!workspaceSupports(content, 'automations')) return null;
  if (input.localMachineId && machineId === input.localMachineId)
    return { workspaceId, machineId, sessionId };
  const ownMachineId = input.lastKnownLocalMachineId ?? input.localMachineId;
  if (ownMachineId && machineId === ownMachineId) return null;
  if (
    !input.hasAutomationProofIssuer ||
    !workspaceSupports(content, 'rpc') ||
    !input.requesterUserId
  )
    return null;
  return {
    workspaceId,
    machineId,
    sessionId,
    remote: { runtime, requesterUserId: input.requesterUserId },
  };
}

import { useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import { localCliStartingAtom, localCliStateAtom } from '@/atoms/local-probe';
import { localAgentRunsWorkspace } from '@/lib/local-agent-runs-workspace';

/** Whether the agent on this computer shows up in the workspace by itself: it is still
 * starting, or already runs the workspace and only its machine is not online yet. */
export function useLocalAgentComesUp(workspaceId: string): boolean {
  return useAtomValue(
    useMemo(
      () =>
        atom(
          (get) =>
            get(localCliStartingAtom) ||
            localAgentRunsWorkspace(get(localCliStateAtom), workspaceId) === true
        ),
      [workspaceId]
    )
  );
}

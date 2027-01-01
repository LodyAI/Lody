import { useMemo, useState, type ReactNode } from 'react';
import { atom, useAtomValue } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { localAgentEnabledAtom, localCliStateAtom } from '@/atoms/local-probe';
import { useWorkspaceName } from '@/hooks/use-workspace-name';
import { isElectronRenderer } from '@/lib/electron';
import { localAgentRunsWorkspace } from '@/lib/local-agent-runs-workspace';
import { E2eeLocalAgentOff } from './e2ee/e2ee-local-agent-off';
import { E2eeSetupList } from './e2ee/e2ee-setup-list';
import { E2eeLocalAgentApproval } from './e2ee-local-agent-approval';

const alone = (row: ReactNode) =>
  row ? <E2eeSetupList testId="e2ee-agents-offer">{row}</E2eeSetupList> : null;

/** Running agents on this computer in the open encrypted workspace, while they do not.
 * `children` places the offer, as in `E2eeLocalAgentApproval`; without it, it is a card. */
export function E2eeLocalAgentOffer({
  askNow,
  needed = false,
  children = alone,
}: {
  askNow?: boolean;
  /** No machine runs agents here: say so even when they are off on this computer. */
  needed?: boolean;
  children?: (row: ReactNode, on?: ReactNode) => ReactNode;
}) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = runtime?.workspaceId ?? '';
  const workspaceName = useWorkspaceName(workspaceId);
  const port = usePlatform().e2eeWorkspaces;
  const localAgentEnabled = useAtomValue(localAgentEnabledAtom);
  const running = useAtomValue(
    useMemo(
      () =>
        atom<'starting' | boolean | null>((get) => {
          const state = get(localCliStateAtom);
          return state?.phase === 'starting'
            ? 'starting'
            : localAgentRunsWorkspace(state, workspaceId);
        }),
      [workspaceId]
    )
  );
  // An agent that is still starting has not said which workspaces it runs. Until then its
  // last answer stands, so no start offers to turn on what already is.
  const [answer, setAnswer] = useState<{ workspaceId: string; value: boolean | null }>(() => ({
    workspaceId,
    value: running === 'starting' ? null : running,
  }));
  const known = answer.workspaceId === workspaceId ? answer.value : null;
  if (running !== 'starting' && (answer.workspaceId !== workspaceId || running !== answer.value)) {
    setAnswer({ workspaceId, value: running });
  }
  const localAgentRunning = running === 'starting' ? known : running;
  const applies = runtime?.contentMode === 'e2ee' && isElectronRenderer();
  if (needed && applies && localAgentEnabled === false)
    return <>{children(<E2eeLocalAgentOff />)}</>;
  return (
    <E2eeLocalAgentApproval
      key={`${runtime?.accountId}:${workspaceId}`}
      workspaceId={workspaceId}
      workspaceName={workspaceName}
      runtime={port?.runtime}
      enabled={applies && localAgentEnabled}
      localAgentRunning={localAgentRunning}
      askNow={askNow}
    >
      {children}
    </E2eeLocalAgentApproval>
  );
}

import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { space } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { E2eeFirstAnswers } from './e2ee/e2ee-first-answers';
import { E2eeDeviceRequestNotice } from './e2ee-device-request-notice';
import { E2eeEncryptedHomeNotices } from './e2ee-encrypted-home-notices';
import { E2eeLocalAgentOffer } from './e2ee-local-agent-offer';
import { E2eeUnopenedWorkspaceNotice } from './e2ee-unopened-workspace-notice';

const styles = stylex.create({
  // Off the composer or the list below. It collapses while nothing waits.
  notices: {
    display: { default: 'flex', ':empty': 'none' },
    flexDirection: 'column',
    gap: space[3],
    marginBottom: space[3],
  },
});

/** What waits for the person on Home: a device they may not know, and below it one thing at a
 * time, the setup card last. News about their other devices and workspaces shows in an
 * ordinary workspace, too. */
export function E2eeHomeNotices({
  embedded = false,
  nothingRuns = false,
  onSettled,
}: {
  /** Keeps only what concerns the send itself. */
  embedded?: boolean;
  /** No machine is there to run a chat. */
  nothingRuns?: boolean;
  /** Called once the first-load notice chain finishes resolving. */
  onSettled?: () => void;
}) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  if (!runtime) return null;
  const { accountId, contentMode, workspaceId } = runtime;
  return (
    <div {...stylex.props(styles.notices)}>
      <E2eeFirstAnswers key={`${accountId}:${workspaceId}`} onSettled={onSettled}>
        {embedded ? (
          <E2eeLocalAgentOffer needed={nothingRuns} />
        ) : contentMode === 'e2ee' && accountId ? (
          <E2eeEncryptedHomeNotices
            runtime={runtime}
            accountId={accountId}
            nothingRuns={nothingRuns}
          />
        ) : (
          <E2eeDeviceRequestNotice>
            <E2eeUnopenedWorkspaceNotice />
          </E2eeDeviceRequestNotice>
        )}
      </E2eeFirstAnswers>
    </div>
  );
}

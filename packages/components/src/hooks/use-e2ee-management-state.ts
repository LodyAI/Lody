import { useEffect, useState } from 'react';
import type { E2eeManagementState, E2eeWorkspaceRuntime } from '@lody/platform';
import { scopedCache } from '../lib/scoped-cache';
import { subscribeE2eeLedgerChanges } from '../providers/e2ee-runtime-notifications';

type ManagementRuntime = Pick<E2eeWorkspaceRuntime, 'managementState'>;
const managementStates = scopedCache<
  ManagementRuntime,
  { order: number; value: E2eeManagementState | null }
>();
/** Counts the reads of all components, because they share the cache. */
let reads = 0;

/** The verified ledger of one workspace, read again on return to the window and whenever it
 * changes. `undefined` until the first answer, `null` where this host cannot read it; a
 * failed later read keeps what was known. */
export function useE2eeManagementState(
  runtime: ManagementRuntime | undefined,
  accountId: string,
  workspaceId: string
): E2eeManagementState | null | undefined {
  const scope = `${accountId}:${workspaceId}`;
  const [known, setKnown] = useState<{ scope: string; value: E2eeManagementState | null }>();
  const read = runtime?.managementState;
  useEffect(() => {
    if (!read || !runtime) return undefined;
    let active = true;
    const load = () => {
      const order = ++reads;
      const settle = (answer: E2eeManagementState | null) => {
        const cached = managementStates.read(runtime, scope)?.value;
        // Neither a failure nor a slow earlier read takes the place of a newer answer.
        const keeps = cached?.value && (!answer || cached.order > order);
        const value = keeps ? cached.value : answer;
        if (!keeps) managementStates.write(runtime, scope, { order, value });
        if (active) setKnown((last) => (value || last?.scope !== scope ? { scope, value } : last));
      };
      void read.call(runtime, workspaceId).then(settle, () => settle(null));
    };
    load();
    window.addEventListener('focus', load);
    const stop = subscribeE2eeLedgerChanges(accountId, workspaceId, load);
    return () => {
      active = false;
      window.removeEventListener('focus', load);
      stop();
    };
  }, [read, runtime, accountId, workspaceId, scope]);
  if (!read) return null;
  if (known?.scope === scope) return known.value;
  return managementStates.read(runtime, scope)?.value.value;
}

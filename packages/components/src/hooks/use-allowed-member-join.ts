import { useEffect, useState } from 'react';
import type { E2eeMemberOffer } from '@lody/cloud-api';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { useCloudQueryState, usePlatform } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useDelayedFlag } from './use-delayed-flag';

/** Without an answer by then, the workspace counts as one this device cannot finish joining. */
const GIVE_UP_MS = 5_000;

/** The request that this device sent with an invitation and still has to finish. */
async function readRequest(runtime: E2eeWorkspaceRuntime, workspaceId: string) {
  const pending = await runtime.pendingMemberJoin!(workspaceId).catch(() => null);
  return pending?.requestId && pending.offer && !pending.joined && pending.submitted !== false
    ? { offer: pending.offer, requestId: pending.requestId }
    : null;
}

/**
 * The invitation that lets this device into a workspace without another device: it asked with
 * it, and was allowed after the person had left the page. Null where there is none, undefined
 * while that is read; a late answer still counts. Only a hint for where to go: that page
 * verifies the admission.
 */
export function useAllowedMemberJoin(
  workspaceId: string | undefined
): E2eeMemberOffer | null | undefined {
  const runtime = usePlatform().e2eeWorkspaces?.runtime;
  const reads = workspaceId !== undefined && runtime?.pendingMemberJoin !== undefined;
  const [read, setRead] = useState<{
    runtime: E2eeWorkspaceRuntime;
    workspaceId: string;
    request: Awaited<ReturnType<typeof readRequest>>;
  }>();
  useEffect(() => {
    if (!reads) return undefined;
    let disposed = false;
    void readRequest(runtime, workspaceId).then((request) => {
      if (!disposed) setRead({ runtime, workspaceId, request });
    });
    return () => {
      disposed = true;
    };
  }, [reads, runtime, workspaceId]);
  const current = read?.runtime === runtime && read?.workspaceId === workspaceId;
  const request = reads ? (current ? read?.request : undefined) : null;
  // The account may be a member through another device, while this request still waits or was
  // turned down. Then the way in is that device.
  const { data, error } = useCloudQueryState(
    cloudOperations.e2eeMembers.claim,
    request ? { workspaceId: request.offer.workspaceId, requestId: request.requestId } : 'skip'
  );
  // While `request` is not there, it already says whether that is final or still read.
  const offer =
    request && (data?.state === 'committed' ? request.offer : data || error ? null : undefined);
  const late = useDelayedFlag(offer === undefined, GIVE_UP_MS);
  return late ? null : offer;
}

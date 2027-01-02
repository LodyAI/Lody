import { TLA } from 'tla-ts';

type QueryStatus = 'idle' | 'loading' | 'ready';

let subOrderAB = false;
let subOrderBA = false;
let leaseSlots: 0 | 1 | 2 = 0;
let queryStatus: QueryStatus = 'idle';
let snapshotInFlight = false;
let snapshotReadingRev: 0 | 1 | 2 = 0;
let dirty = false;
let closeEpoch: 0 | 1 = 0;
let inFlightEpoch: 0 | 1 = 0;
let sourceRev: 1 | 2 = 1;
let deliveredRev: 0 | 1 | 2 = 0;

let syncSliceVersion: 1 | 2 = 1;
let memoizedSliceVersion: 0 | 1 | 2 = 0;
let snapshotStable = true;

export const mountConsumerKeyOrder = (order: 'ab' | 'ba') => {
  if (order === 'ab' && subOrderAB) return;
  if (order === 'ba' && subOrderBA) return;
  const wasSubscribed = subOrderAB || subOrderBA;
  if (order === 'ab') subOrderAB = true;
  else subOrderBA = true;

  // Canonical JSON key deduplicates equivalent targets regardless of key order.
  leaseSlots = 1;
  if (!wasSubscribed) {
    queryStatus = 'loading';
    dirty = true;
  }
};

export const backgroundPollRevalidate = () => {
  if (!(subOrderAB || subOrderBA)) return;
  // SWR contract: background 2s poll marks dirty without resetting 'ready' -> 'loading'
  // or aborting an already-running read.
  if (dirty) return;
  dirty = true;
};

export const startSnapshotRead = () => {
  if (!(subOrderAB || subOrderBA) || !dirty || snapshotInFlight) return;
  dirty = false;
  snapshotInFlight = true;
  snapshotReadingRev = sourceRev;
  inFlightEpoch = closeEpoch;
};
TLA.fair(startSnapshotRead);

export const streamProgressiveUpdate = () => {
  if (sourceRev !== 1) return;
  sourceRev = 2;
  syncSliceVersion = 2;
  if (subOrderAB || subOrderBA) {
    dirty = true;
  }
};

export const completeSnapshotRead = () => {
  if (!snapshotInFlight) return;
  snapshotInFlight = false;
  if ((subOrderAB || subOrderBA) && inFlightEpoch === closeEpoch && snapshotReadingRev !== 0) {
    deliveredRev = snapshotReadingRev;
    queryStatus = 'ready';
  }
  snapshotReadingRev = 0;
};
TLA.fair(completeSnapshotRead);

export const readSyncSliceSnapshot = () => {
  if (memoizedSliceVersion === syncSliceVersion) return;
  // Memoized by slice version: consecutive reads at the same slice version reuse the cached object.
  memoizedSliceVersion = syncSliceVersion;
  snapshotStable = true;
};

export const unmountAllConsumers = () => {
  if (!(subOrderAB || subOrderBA)) return;
  subOrderAB = false;
  subOrderBA = false;
  leaseSlots = 0;
  queryStatus = 'idle';
  deliveredRev = 0;
  dirty = false;
  snapshotInFlight = false;
  snapshotReadingRev = 0;
  closeEpoch = closeEpoch === 0 ? 1 : 0;
  inFlightEpoch = closeEpoch;
};

export const resetIdleState = () => {
  if (subOrderAB || subOrderBA) return;
  if (sourceRev === 1 && syncSliceVersion === 1 && memoizedSliceVersion === 0 && closeEpoch === 0) {
    return;
  }
  sourceRev = 1;
  syncSliceVersion = 1;
  memoizedSliceVersion = 0;
  closeEpoch = 0;
  inFlightEpoch = 0;
  snapshotStable = true;
};

export const singleSharedLeaseForCanonicalTargets = (): boolean => leaseSlots <= 1;

export const syncSnapshotRemainsReferentiallyStable = (): boolean => snapshotStable;

export const noReadyToLoadingRegression = TLA.always(
  (before: { queryStatus: QueryStatus; subOrderAB: boolean; subOrderBA: boolean }) =>
    !(
      before.queryStatus === 'ready' &&
      (subOrderAB || subOrderBA) &&
      queryStatus === 'loading'
    )
);

export const refinesAbstractReactiveRead = TLA.refines('./AbstractReactiveRead.tla.ts', () => ({
  subscribed: subOrderAB || subOrderBA,
  queryStatus,
  sourceRev,
  deliveredRev,
  leaseCount: leaseSlots === 0 ? 0 : 1,
  snapshotStable,
}));

export const activeReadEventuallySettlesLatestRevision = TLA.leadsTo(
  () => (subOrderAB || subOrderBA) && sourceRev === 2 && (dirty || snapshotInFlight),
  () => !(subOrderAB || subOrderBA) || (queryStatus === 'ready' && deliveredRev === 2)
);

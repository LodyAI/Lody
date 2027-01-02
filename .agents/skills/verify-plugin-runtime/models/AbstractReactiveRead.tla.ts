type QueryStatus = 'idle' | 'loading' | 'ready';

let subscribed = false;
let queryStatus: QueryStatus = 'idle';
let sourceRev: 1 | 2 = 1;
let deliveredRev: 0 | 1 | 2 = 0;
let leaseCount: 0 | 1 = 0;
let snapshotStable = true;

export const subscribe = () => {
  if (subscribed) return;
  subscribed = true;
  leaseCount = 1;
  queryStatus = 'loading';
};

export const deliverRevision = (rev: 1 | 2) => {
  if (!subscribed) return;
  if (rev < deliveredRev || rev > sourceRev) return;
  if (queryStatus === 'ready' && deliveredRev === rev) return;
  queryStatus = 'ready';
  deliveredRev = rev;
};

export const advanceSource = () => {
  if (sourceRev !== 1) return;
  sourceRev = 2;
};

export const unsubscribe = () => {
  if (!subscribed) return;
  subscribed = false;
  leaseCount = 0;
  queryStatus = 'idle';
  deliveredRev = 0;
};

export const resetIdleSource = () => {
  if (subscribed || sourceRev === 1) return;
  sourceRev = 1;
  snapshotStable = true;
};

export const singleCanonicalLease = (): boolean => leaseCount <= 1;

export const noSyncSnapshotChurn = (): boolean => snapshotStable;

export const readyCarriesMaterializedRevision = (): boolean =>
  queryStatus !== 'ready' || deliveredRev >= 1;

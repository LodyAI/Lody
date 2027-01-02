import { TLA } from 'tla-ts';

type HostSlotA = 'empty' | 'registered' | 'cleanup_failed';
type HostSlotB = 'empty' | 'registered';
type Digest = 'none' | 'v1' | 'v2';
type RouteStatus = 'resolving' | 'ready' | 'disabled' | 'not_installed';

let admitted = true;
let revisionBucket: 0 | 1 | 2 = 0;
let installedA = false;
let enabledA = false;
let digestA: Digest = 'none';
let cleanupFaultA = false;
let hostSlotA: HostSlotA = 'empty';
let capturedDigestA: Digest = 'none';
let capturedAllocA: 0 | 1 | 2 = 0;
let currentAllocA: 0 | 1 | 2 = 0;
let closureAuthorizedA = false;
let routeStateA: RouteStatus = 'resolving';

let installedB = false;
let enabledB = false;
let hostSlotB: HostSlotB = 'empty';

let closingWorkspace = false;
let pendingCloseA = false;
let pendingCloseB = false;

const recomputeDerived = () => {
  closureAuthorizedA =
    admitted &&
    !closingWorkspace &&
    installedA &&
    enabledA &&
    hostSlotA === 'registered' &&
    capturedDigestA !== 'none' &&
    capturedDigestA === digestA;

  routeStateA =
    !admitted || closingWorkspace || revisionBucket === 0
      ? 'resolving'
      : !installedA
        ? 'not_installed'
        : !enabledA || hostSlotA !== 'registered'
          ? 'disabled'
          : 'ready';
};

export const finishEmptyCatalogPoll = () => {
  if (!admitted || closingWorkspace || revisionBucket !== 0 || installedA) return;
  revisionBucket = 1;
  recomputeDerived();
};

export const publishInstallations = (nextDigest: 'v1' | 'v2', faultOnCleanupA: boolean) => {
  if (!admitted || closingWorkspace || hostSlotA === 'cleanup_failed') return;
  revisionBucket = revisionBucket === 0 ? 1 : 2;
  installedA = true;
  enabledA = true;
  cleanupFaultA = faultOnCleanupA;
  currentAllocA = currentAllocA === 0 ? 1 : 2;

  if (hostSlotA !== 'registered' || digestA !== nextDigest) {
    digestA = nextDigest;
    hostSlotA = 'registered';
    capturedDigestA = nextDigest;
    capturedAllocA = currentAllocA;
  }

  installedB = true;
  enabledB = true;
  hostSlotB = 'registered';
  recomputeDerived();
};

export const refreshCatalogNewRecordObjects = () => {
  if (!admitted || closingWorkspace || revisionBucket === 0 || !installedA) return;
  revisionBucket = 2;
  currentAllocA = currentAllocA === 1 ? 2 : 1;
  recomputeDerived();
};

export const disablePluginA = () => {
  if (!admitted || closingWorkspace || !installedA || !enabledA || hostSlotA !== 'registered') {
    return;
  }
  enabledA = false;
  if (cleanupFaultA) {
    hostSlotA = 'cleanup_failed';
  } else {
    hostSlotA = 'empty';
  }
  capturedDigestA = 'none';
  capturedAllocA = 0;
  recomputeDerived();
};

export const retryCleanupPluginA = () => {
  if (closingWorkspace || hostSlotA !== 'cleanup_failed') return;
  cleanupFaultA = false;
  hostSlotA = 'empty';
  recomputeDerived();
};

export const beginCloseWorkspace = () => {
  if (!admitted || closingWorkspace) return;
  closingWorkspace = true;
  pendingCloseA = hostSlotA === 'registered';
  pendingCloseB = hostSlotB === 'registered';
  installedA = false;
  enabledA = false;
  installedB = false;
  enabledB = false;
  revisionBucket = 0;
  capturedDigestA = 'none';
  capturedAllocA = 0;
  recomputeDerived();
};

export const settleCloseSlotA = () => {
  if (!closingWorkspace || !pendingCloseA) return;
  pendingCloseA = false;
  hostSlotA = cleanupFaultA ? 'cleanup_failed' : 'empty';
  if (!pendingCloseB) {
    closingWorkspace = false;
    admitted = false;
  }
  recomputeDerived();
};
TLA.fair(settleCloseSlotA);

export const settleCloseSlotB = () => {
  if (!closingWorkspace || !pendingCloseB) return;
  pendingCloseB = false;
  hostSlotB = 'empty';
  if (!pendingCloseA) {
    closingWorkspace = false;
    admitted = false;
  }
  recomputeDerived();
};
TLA.fair(settleCloseSlotB);

export const finishIdleClose = () => {
  if (!closingWorkspace || pendingCloseA || pendingCloseB) return;
  closingWorkspace = false;
  admitted = false;
  recomputeDerived();
};
TLA.fair(finishIdleClose);

export const readmitWorkspace = () => {
  if (admitted || closingWorkspace) return;
  admitted = true;
  revisionBucket = 0;
  installedA = false;
  enabledA = false;
  digestA = 'none';
  cleanupFaultA = false;
  hostSlotA = 'empty';
  capturedDigestA = 'none';
  capturedAllocA = 0;
  currentAllocA = 0;
  installedB = false;
  enabledB = false;
  hostSlotB = 'empty';
  recomputeDerived();
};

export const noPrematureNotInstalled = (): boolean =>
  revisionBucket > 0 || routeStateA === 'resolving';

export const activeSlotPreservesClosureAuthorization = (): boolean =>
  !(admitted && !closingWorkspace && installedA && enabledA && hostSlotA === 'registered') ||
  closureAuthorizedA;

export const refinesAbstractClientHost = TLA.refines('./AbstractClientHost.tla.ts', () => ({
  catalogSettled: admitted && !closingWorkspace && revisionBucket > 0,
  slotA:
    hostSlotA === 'cleanup_failed' || (closingWorkspace && pendingCloseA && cleanupFaultA)
      ? 'cleanup_failed'
      : hostSlotA === 'registered' && admitted && !closingWorkspace
        ? 'active'
        : 'inactive',
  slotB: hostSlotB === 'registered' && admitted && !closingWorkspace ? 'active' : 'inactive',
  closureValidA: closureAuthorizedA,
  routeStatusA: routeStateA,
}));

export const closingAlwaysReleasesHealthySiblingB = TLA.leadsTo(
  () => closingWorkspace && pendingCloseB,
  () => hostSlotB === 'empty'
);

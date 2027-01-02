type SlotState = 'inactive' | 'active' | 'cleanup_failed';
type RouteStatus = 'resolving' | 'ready' | 'disabled' | 'not_installed';

let catalogSettled = false;
let slotA: SlotState = 'inactive';
let slotB: SlotState = 'inactive';
let closureValidA = false;
let routeStatusA: RouteStatus = 'resolving';

export const settleEmptyCatalog = () => {
  if (catalogSettled || slotA !== 'inactive') return;
  catalogSettled = true;
  routeStatusA = 'not_installed';
};

export const activateA = () => {
  if (slotA === 'active') return;
  catalogSettled = true;
  slotA = 'active';
  closureValidA = true;
  routeStatusA = 'ready';
};

export const disableA = () => {
  if (slotA !== 'active') return;
  catalogSettled = true;
  slotA = 'inactive';
  closureValidA = false;
  routeStatusA = 'disabled';
};

export const uninstallA = () => {
  if (!catalogSettled || (slotA === 'inactive' && routeStatusA === 'not_installed')) return;
  slotA = 'inactive';
  closureValidA = false;
  routeStatusA = 'not_installed';
};

export const failCleanupA = () => {
  if (slotA !== 'active') return;
  catalogSettled = true;
  slotA = 'cleanup_failed';
  closureValidA = false;
  routeStatusA = 'disabled';
};

export const retryCleanupA = () => {
  if (slotA !== 'cleanup_failed') return;
  slotA = 'inactive';
  closureValidA = false;
};

export const activateB = () => {
  if (slotB === 'active') return;
  catalogSettled = true;
  slotB = 'active';
};

export const publishCatalogBatch = (enableA: boolean, enableB: boolean) => {
  if (slotA === 'cleanup_failed') return;
  catalogSettled = true;
  slotA = enableA ? 'active' : 'inactive';
  slotB = enableB ? 'active' : 'inactive';
  closureValidA = enableA;
  routeStatusA = enableA ? 'ready' : 'disabled';
};

export const deactivateB = () => {
  if (slotB !== 'active') return;
  slotB = 'inactive';
};

export const closeWorkspace = () => {
  if (
    !catalogSettled &&
    slotA === 'inactive' &&
    slotB === 'inactive' &&
    routeStatusA === 'resolving'
  ) {
    return;
  }
  if (slotA === 'active') {
    slotA = 'inactive';
  }
  slotB = 'inactive';
  closureValidA = false;
  catalogSettled = false;
  routeStatusA = 'resolving';
};

export const closeWorkspaceWithFailedA = () => {
  if (slotA !== 'active') return;
  slotA = 'cleanup_failed';
  slotB = 'inactive';
  closureValidA = false;
  catalogSettled = false;
  routeStatusA = 'resolving';
};

export const resetWorkspace = () => {
  if (
    !catalogSettled &&
    slotA === 'inactive' &&
    slotB === 'inactive' &&
    !closureValidA &&
    routeStatusA === 'resolving'
  ) {
    return;
  }
  catalogSettled = false;
  slotA = 'inactive';
  slotB = 'inactive';
  closureValidA = false;
  routeStatusA = 'resolving';
};

export const noPrematureNotInstalled = (): boolean =>
  catalogSettled || routeStatusA === 'resolving';

export const activeRegistrationKeepsClosure = (): boolean => slotA !== 'active' || closureValidA;

export const routeMatchesActiveSlot = (): boolean =>
  !catalogSettled || slotA !== 'active' || routeStatusA === 'ready';

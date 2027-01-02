import { TLA } from 'tla-ts';

type WorkspaceContent = 'none' | 'v1' | 'v2' | 'v3' | 'user_edit';
type RowState = 'none' | 'pending' | 'created' | 'adopted' | 'preserved' | 'removed';
type Provenance = 'none' | 'created' | 'adopted';
type Revision = 'none' | 'v1' | 'v2' | 'v3';

let workspaceContent: WorkspaceContent = 'none';
let rowState: RowState = 'none';
let rowProvenance: Provenance = 'none';
let rowBaseline: Revision = 'none';
let rowPendingFrom: 'none' | 'v1' | 'v2' = 'none';
let settledRev: Revision = 'none';

let foreignPromptState: 'none' | 'created' | 'preserved' = 'none';
let ownedRoleState: 'none' | 'created' | 'removed' = 'none';
let removing = false;
let workflowRemoved = false;

export const seedPreexistingWorkspaceV1 = () => {
  if (workspaceContent !== 'none' || settledRev !== 'none' || rowState !== 'none') return;
  workspaceContent = 'v1';
  rowProvenance = 'adopted';
};

export const applyInitialV1 = () => {
  if (settledRev !== 'none' || rowState !== 'none' || removing) return;
  if (workspaceContent === 'none') {
    workspaceContent = 'v1';
    rowState = 'created';
    rowProvenance = 'created';
  } else if (workspaceContent === 'v1') {
    rowState = 'adopted';
    rowProvenance = 'adopted';
  } else {
    return;
  }
  rowBaseline = 'v1';
  rowPendingFrom = 'none';
  settledRev = 'v1';
  foreignPromptState = 'created';
  ownedRoleState = 'created';
  workflowRemoved = false;
};

export const interruptUpdateToV2 = (crashTiming: 'before_write' | 'after_write') => {
  if (
    removing ||
    workflowRemoved ||
    settledRev !== 'v1' ||
    (rowState !== 'created' && rowState !== 'adopted') ||
    workspaceContent !== 'v1'
  ) {
    return;
  }
  rowState = 'pending';
  rowPendingFrom = 'v1';
  rowBaseline = 'v2';
  if (crashTiming === 'after_write') {
    workspaceContent = 'v2';
    settledRev = 'v2';
  }
};

export const retryOrAdvanceUpdate = (remote: 'v2' | 'v3') => {
  if (removing || workflowRemoved || settledRev === 'none') return;
  if (workspaceContent === 'user_edit') return;

  if (rowState === 'pending') {
    const isAlreadyAtRemote = workspaceContent === rowBaseline && remote === rowBaseline;
    if (isAlreadyAtRemote) {
      rowState = rowProvenance === 'adopted' ? 'adopted' : 'created';
      rowPendingFrom = 'none';
      settledRev = remote;
      return;
    }
    if (workspaceContent === rowPendingFrom || workspaceContent === rowBaseline) {
      workspaceContent = remote;
      rowBaseline = remote;
      rowPendingFrom = 'none';
      rowState = rowProvenance === 'adopted' ? 'adopted' : 'created';
      settledRev = remote;
    }
    return;
  }

  if (rowState === 'created' || rowState === 'adopted') {
    if (settledRev === remote || (settledRev === 'v3' && remote === 'v2')) return;
    if (workspaceContent === rowBaseline) {
      workspaceContent = remote;
      rowBaseline = remote;
      // Preserve 'adopted' provenance across fast-forward updates so later removal never deletes it.
      rowState = rowProvenance === 'adopted' ? 'adopted' : 'created';
      settledRev = remote;
    }
  }
};
TLA.fair(retryOrAdvanceUpdate);

export const userEditWorkspaceResource = () => {
  if (
    removing ||
    workflowRemoved ||
    settledRev === 'none' ||
    rowState === 'pending' ||
    workspaceContent === 'user_edit'
  ) {
    return;
  }
  workspaceContent = 'user_edit';
};

export const beginRemoveWorkflow = () => {
  if (removing || workflowRemoved || settledRev === 'none' || rowState === 'pending') return;
  removing = true;
};

export const removeStepForeignPrompt = () => {
  if (!removing || foreignPromptState !== 'created') return;
  // Non-owned prompt marks 'preserved' instead of throwing mid-loop.
  foreignPromptState = 'preserved';
};
TLA.fair(removeStepForeignPrompt);

export const removeStepOwnedAndAdoptedRows = () => {
  if (!removing || foreignPromptState === 'created') return;
  ownedRoleState = 'removed';
  if (
    rowState === 'adopted' ||
    rowProvenance === 'adopted' ||
    workspaceContent !== rowBaseline
  ) {
    rowState = 'preserved';
  } else {
    workspaceContent = 'none';
    rowState = 'removed';
  }
  removing = false;
  workflowRemoved = true;
};
TLA.fair(removeStepOwnedAndAdoptedRows);

export const resetWorkflowSandbox = () => {
  if (removing) return;
  if (!workflowRemoved && !(settledRev === 'none' && workspaceContent !== 'none')) return;
  workspaceContent = 'none';
  rowState = 'none';
  rowProvenance = 'none';
  rowBaseline = 'none';
  rowPendingFrom = 'none';
  settledRev = 'none';
  foreignPromptState = 'none';
  ownedRoleState = 'none';
  workflowRemoved = false;
};

export const receiptNeverClaimsUnwrittenContent = (): boolean =>
  workflowRemoved ||
  rowState === 'pending' ||
  settledRev === 'none' ||
  workspaceContent === 'user_edit' ||
  workspaceContent === settledRev;

export const adoptedResourceNeverDeletedOnRemove = (): boolean =>
  !(rowProvenance === 'adopted' && workspaceContent === 'none');

export const refinesAbstractWorkflowSharing = TLA.refines(
  './AbstractWorkflowSharing.tla.ts',
  () => ({
    workspaceContent,
    provenance: rowProvenance,
    receiptInstalledRev: settledRev,
    foreignPromptPresent: foreignPromptState !== 'none',
    ownedRolePresent: ownedRoleState === 'created',
    workflowRemoved,
  })
);

export const interruptedPendingEventuallyConverges = TLA.leadsTo(
  () => rowState === 'pending' && workspaceContent !== 'user_edit',
  () => rowState !== 'pending' && workspaceContent === settledRev
);

export const removalAlwaysFinishesAllRows = TLA.leadsTo(
  () => removing,
  () => !removing && workflowRemoved && ownedRoleState === 'removed' && foreignPromptState === 'preserved'
);

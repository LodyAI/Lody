type WorkspaceContent = 'none' | 'v1' | 'v2' | 'v3' | 'user_edit';
type Provenance = 'none' | 'created' | 'adopted';
type SettledRevision = 'none' | 'v1' | 'v2' | 'v3';

let workspaceContent: WorkspaceContent = 'none';
let provenance: Provenance = 'none';
let receiptInstalledRev: SettledRevision = 'none';
let foreignPromptPresent = false;
let ownedRolePresent = false;
let workflowRemoved = false;

export const seedPreexistingV1 = () => {
  if (workspaceContent !== 'none' || receiptInstalledRev !== 'none') return;
  workspaceContent = 'v1';
  provenance = 'adopted';
};

export const installV1 = () => {
  if (receiptInstalledRev !== 'none') return;
  if (workspaceContent === 'none') {
    workspaceContent = 'v1';
    provenance = 'created';
  } else if (workspaceContent === 'v1') {
    provenance = 'adopted';
  } else {
    return;
  }
  receiptInstalledRev = 'v1';
  foreignPromptPresent = true;
  ownedRolePresent = true;
  workflowRemoved = false;
};

export const fastForwardRevision = (nextRev: 'v2' | 'v3') => {
  if (workflowRemoved || receiptInstalledRev === 'none') return;
  if (workspaceContent !== receiptInstalledRev) return;
  if (receiptInstalledRev === nextRev) return;
  if (receiptInstalledRev === 'v3' && nextRev === 'v2') return;
  workspaceContent = nextRev;
  receiptInstalledRev = nextRev;
};

export const userEditPrimary = () => {
  if (workflowRemoved || receiptInstalledRev === 'none' || workspaceContent === 'user_edit') return;
  workspaceContent = 'user_edit';
};

export const removeWorkflow = () => {
  if (workflowRemoved || receiptInstalledRev === 'none') return;
  workflowRemoved = true;
  ownedRolePresent = false;
  // Foreign-owned prompts and adopted or user-edited primary resources are preserved.
  if (provenance === 'created' && workspaceContent === receiptInstalledRev) {
    workspaceContent = 'none';
  }
};

export const resetWorkflow = () => {
  if (!workflowRemoved && !(receiptInstalledRev === 'none' && workspaceContent !== 'none')) return;
  workspaceContent = 'none';
  provenance = 'none';
  receiptInstalledRev = 'none';
  foreignPromptPresent = false;
  ownedRolePresent = false;
  workflowRemoved = false;
};

export const receiptNeverClaimsUnwrittenRevision = (): boolean =>
  workflowRemoved ||
  receiptInstalledRev === 'none' ||
  workspaceContent === 'user_edit' ||
  workspaceContent === receiptInstalledRev;

export const adoptedResourceNeverErased = (): boolean =>
  !(provenance === 'adopted' && workspaceContent === 'none');

export const removalCompletesPastForeignPrompt = (): boolean =>
  !workflowRemoved || (!ownedRolePresent && foreignPromptPresent);

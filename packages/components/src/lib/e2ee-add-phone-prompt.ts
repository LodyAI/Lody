const PREFIX = 'lody.e2ee.addPhonePrompt.v1:';
const promptKey = (accountId: string, workspaceId: string) =>
  `${PREFIX}${accountId}:${workspaceId}`;

/** This device just created or first joined the workspace: suggest adding a phone once. */
export function offerAddPhonePrompt(storage: Storage, accountId: string, workspaceId: string) {
  try {
    const key = promptKey(accountId, workspaceId);
    // A finished prompt stays finished when a completed join is reported again.
    if (storage.getItem(key) === null) storage.setItem(key, 'offered');
  } catch {
    // Display only: losing the suggestion must not fail a creation or join.
  }
}

export function addPhonePromptOffered(
  storage: Storage | null,
  accountId: string,
  workspaceId: string
) {
  if (!storage) return false;
  try {
    return storage.getItem(promptKey(accountId, workspaceId)) === 'offered';
  } catch {
    return false;
  }
}

/** Dismissed, or a phone was added. */
export function finishAddPhonePrompt(
  storage: Storage | null,
  accountId: string,
  workspaceId: string
) {
  if (!storage) return;
  try {
    storage.setItem(promptKey(accountId, workspaceId), 'done');
  } catch {
    // The card still closes for this page.
  }
}
